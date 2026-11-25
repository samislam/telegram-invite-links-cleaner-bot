/**
 * Background verification of public t.me/name links: one getChat('@name') per username, EVER
 * (the result is stored), so person/bot usernames never reach /list.
 *
 * Username lookups are among the most tightly limited operations on Telegram, so this is
 * deliberately slow and bounded:
 * - one check every USERNAME_CHECK_INTERVAL_MS (default 10 s), sequential;
 * - at most USERNAME_CHECKS_PER_DAY checks per rolling 24 h, counted from the DB (survives
 *   restarts); the rest simply waits;
 * - every call still goes through the global rate limiter (429 → global pause);
 * - temporary failures back off (10 min × attempts) instead of retrying quickly.
 */
import { TelegramError, type Telegram } from 'telegraf'
import { env } from '../service/validate-env'
import { prisma } from '../db/prisma'
import { notifyOwnerNewLink } from '../owner/new-link-notification'

const CHAT_TYPES = new Set(['channel', 'supergroup', 'group'])
const IDLE_WAIT_MS = 5 * 60_000
const BUDGET_WAIT_MS = 10 * 60_000
const RETRY_BASE_MS = 10 * 60_000
const MAX_ATTEMPTS = 5
const DAY_MS = 24 * 60 * 60_000

let wake: (() => void) | null = null
let running = false

export const wakeUsernameVerifier = () => wake?.()

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      wake = null
      resolve()
    }
    wake = done
  })

export const stopUsernameVerifier = () => {
  running = false
  wake?.()
}

export const startUsernameVerifier = (telegram: Telegram) => {
  if (running) return
  running = true
  void (async () => {
    while (running) {
      try {
        await sleep(await checkNext(telegram))
      } catch (err) {
        console.error('[verify] loop error:', err)
        await sleep(BUDGET_WAIT_MS)
      }
    }
  })()
}

/** Checks one pending username; returns how long to wait before the next round. */
const checkNext = async (telegram: Telegram): Promise<number> => {
  const now = new Date()
  const used = await prisma.collectedLink.count({
    where: { checkedAt: { gte: new Date(+now - DAY_MS) } },
  })
  if (used >= env.USERNAME_CHECKS_PER_DAY) return BUDGET_WAIT_MS

  const doc = await prisma.collectedLink.findFirst({
    where: { status: 'pending', OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
    orderBy: { firstSeenAt: 'asc' },
  })
  if (!doc) return IDLE_WAIT_MS

  try {
    const chat = await telegram.getChat(`@${doc.username}`)
    if (CHAT_TYPES.has(chat.type)) {
      await prisma.collectedLink.update({
        where: { id: doc.id },
        data: {
          status: 'verified',
          chatType: chat.type,
          chatTitle: 'title' in chat ? chat.title : null,
          checkedAt: new Date(),
          checkAttempts: { increment: 1 },
        },
      })
      notifyOwnerNewLink(telegram)
    } else {
      await reject(doc.id, `is a ${chat.type} chat`)
    }
  } catch (err) {
    if (err instanceof TelegramError && err.code === 400) {
      // "chat not found" etc. — a person, a bot, or a username that doesn't exist
      await reject(doc.id, err.description)
    } else {
      const attempts = doc.checkAttempts + 1
      const giveUp = attempts >= MAX_ATTEMPTS
      await prisma.collectedLink.update({
        where: { id: doc.id },
        data: {
          status: giveUp ? 'rejected' : 'pending',
          checkedAt: new Date(),
          checkAttempts: attempts,
          checkError: String(err),
          nextCheckAt: new Date(Date.now() + RETRY_BASE_MS * attempts),
        },
      })
      console.warn(`[verify] @${doc.username} check failed (attempt ${attempts}): ${String(err)}`)
    }
  }
  return env.USERNAME_CHECK_INTERVAL_MS
}

const reject = (id: number, reason: string) =>
  prisma.collectedLink.update({
    where: { id },
    data: {
      status: 'rejected',
      checkedAt: new Date(),
      checkError: reason,
      checkAttempts: { increment: 1 },
    },
  })
