/**
 * Background verification of public t.me/name links: one getChat('@name') per username, EVER
 * (the result is stored), so person/bot usernames never reach /list.
 *
 * Username lookups are among the most tightly limited operations on Telegram, so this is
 * deliberately slow and bounded:
 * - at least USERNAME_CHECK_INTERVAL_MS (default 10 s) between two lookups, ALWAYS — incoming
 *   links can only end the idle wait, never shorten the gap;
 * - at most USERNAME_CHECKS_PER_DAY lookups per rolling 24 h, counting every CALL (persisted);
 * - a 429 is never retried: verification pauses for max(1 h, retry_after × 10), persisted, on
 *   top of the limiter's global pause;
 * - other temporary failures back off (10 min × attempts).
 */
import { TelegramError, type Telegram } from 'telegraf'
import { env } from '../service/validate-env'
import { prisma } from '../db/prisma'
import { getState, setState } from '../db/bot-state'
import { isFloodError } from '../telegram/rate-limiter'
import { notifyOwnerNewLink } from '../owner/new-link-notification'

const CHAT_TYPES = new Set(['channel', 'supergroup', 'group'])
const IDLE_WAIT_MS = 5 * 60_000
const ERROR_WAIT_MS = 10 * 60_000
const RETRY_BASE_MS = 10 * 60_000
const MAX_ATTEMPTS = 5
const DAY_MS = 24 * 60 * 60_000
const MIN_FLOOD_PAUSE_MS = 60 * 60_000

const CALLS_KEY = 'verifier-calls'
const PAUSE_KEY = 'verifier-paused-until'

let wakeIdle: (() => void) | null = null
let running = false
let lastCallAt = 0

/** New pending links arrived: end the IDLE wait (never the minimum gap between lookups). */
export const wakeUsernameVerifier = () => wakeIdle?.()

const sleep = (ms: number, wakeable: boolean) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, Math.max(0, ms))
    function done() {
      clearTimeout(timer)
      if (wakeIdle === done) wakeIdle = null
      resolve()
    }
    if (wakeable) wakeIdle = done
  })

let stopSleep: (() => void) | null = null

export const stopUsernameVerifier = () => {
  running = false
  wakeIdle?.()
  stopSleep?.()
}

/** Sleep that only `stopUsernameVerifier` can interrupt. */
const fixedSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, Math.max(0, ms))
    function done() {
      clearTimeout(timer)
      stopSleep = null
      resolve()
    }
    stopSleep = done
  })

export const startUsernameVerifier = (telegram: Telegram) => {
  if (running) return
  running = true
  void (async () => {
    while (running) {
      try {
        // the minimum gap since the last lookup is never shortened
        const gap = lastCallAt + env.USERNAME_CHECK_INTERVAL_MS - Date.now()
        if (gap > 0) {
          await fixedSleep(gap)
          continue
        }
        const wait = await checkNext(telegram)
        if (wait > 0) await sleep(wait, wait === IDLE_WAIT_MS)
      } catch (err) {
        console.error('[verify] loop error:', err)
        await fixedSleep(ERROR_WAIT_MS)
      }
    }
  })()
}

/** Timestamps of lookups in the last 24 h (persisted, pruned). */
const recentCalls = async (now: number) =>
  ((await getState<number[]>(CALLS_KEY)) ?? []).filter((t) => t > now - DAY_MS)

/** Checks one pending username; returns how long to wait (0 = next round right away). */
const checkNext = async (telegram: Telegram): Promise<number> => {
  const now = Date.now()

  const pausedUntil = (await getState<number>(PAUSE_KEY)) ?? 0
  if (pausedUntil > now) return Math.min(pausedUntil - now, 2_147_483_647)

  const calls = await recentCalls(now)
  // after a restart, the gap counts from the last persisted lookup (not from 0)
  const last = calls.at(-1) ?? 0
  if (last + env.USERNAME_CHECK_INTERVAL_MS > now) {
    lastCallAt = Math.max(lastCallAt, last)
    return 0
  }
  if (calls.length >= env.USERNAME_CHECKS_PER_DAY) {
    // wait until the oldest lookup leaves the 24 h window
    return Math.max(60_000, calls[0] + DAY_MS - now)
  }

  const doc = await prisma.collectedLink.findFirst({
    where: {
      status: 'pending',
      OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: new Date(now) } }],
    },
    orderBy: { firstSeenAt: 'asc' },
  })
  if (!doc) return IDLE_WAIT_MS

  // count the call BEFORE making it (budget is about calls, success or not)
  lastCallAt = now
  await setState(CALLS_KEY, [...calls, now])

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
    if (isFloodError(err)) {
      // never push a flood-limited method: pause ALL lookups for a long, persisted while
      const retryAfter = err.parameters?.retry_after ?? 60
      const pauseMs = Math.max(MIN_FLOOD_PAUSE_MS, retryAfter * 10_000)
      await setState(PAUSE_KEY, Date.now() + pauseMs)
      console.warn(
        `[verify] 429 on username lookup (retry_after=${retryAfter}s) → lookups paused for ${Math.round(pauseMs / 60_000)} min`
      )
      return 0 // the loop re-reads the pause
    }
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
  return 0 // next round; the loop enforces the minimum gap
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
