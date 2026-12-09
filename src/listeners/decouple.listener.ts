/**
 * Cleans a chat, one BATCH at a time (messages forwarded together → one batch):
 *
 *   1. new links are saved to the DB outbox (ProcessedLink with messageId=null) — BEFORE anything
 *      is deleted, so nothing can be lost;
 *   2. the batch's messages are deleted (one deleteMessages call per 100);
 *   3. "⏳ Processing..." → edited to "Found N links / D duplicates / K new / Sending now...";
 *   4. the new links are posted one by one (paced by the rate limiter);
 *   5. the status message is deleted and a result with an OK button is posted.
 *
 * Unsent outbox links (crash, restart, Telegram trouble) are re-sent on the next start.
 * A batch without any links is just deleted silently (no status/result noise).
 */
import { TelegramError, type Telegram } from 'telegraf'
import { bot } from '../lib/bot'
import { env } from '../service/validate-env'
import { prisma, isUniqueViolation } from '../db/prisma'
import { clearState, listStates, setState } from '../db/bot-state'
import { extractLinks, type ExtractedLink } from '../links/links'
import { requestDelete } from '../telegram/batched-deleter'
import { ChatBlockedError, isChatRejection } from '../telegram/rate-limiter'
import { limiter } from '../telegram/install-rate-limiter'
import { BatchCollector } from '../cleaner/batch-collector'
import {
  BATCH_OK,
  foundText,
  okKeyboard,
  processingText,
  resultText,
} from '../cleaner/batch-report'
import { fireAndForget } from '../utils/fire-and-forget'
import { knownExpired } from '../expired/expired-links'
import { setExpiredReaction } from '../expired/expired-marker'
import {
  getContent,
  isCommand,
  isContentMessage,
  type MessageListener,
} from '../utils/register-message-listeners'

export interface BatchItem {
  /** The user's message to delete; null when the links didn't come from a message (/list Process). */
  messageId: number | null
  links: ExtractedLink[]
  username: string | null
  userId: number | null
}

interface Claim {
  id: number
  key: string
  display: string
}

const STATUS_PREFIX = 'batch-status:'

/** Telegram refused this specific message for good (e.g. bad request) — don't retry it. */
const isPermanent = (err: unknown) =>
  err instanceof TelegramError && err.code >= 400 && err.code < 500 && err.code !== 429

/** The whole chat is unreachable (user blocked the bot / chat gone) — stop sending to it. */
const isChatDead = (err: unknown) => err instanceof ChatBlockedError || isChatRejection(err)

type SendResult = 'sent' | 'failed' | 'chat-dead'

let telegramRef: Telegram | null = null

const collector = new BatchCollector<BatchItem>({
  idleMs: env.BATCH_IDLE_MS,
  maxWaitMs: env.BATCH_MAX_WAIT_MS,
  run: (chatId, items) => processBatch(telegramRef!, chatId, items),
})

export const decoupleListener: MessageListener = (ctx) => {
  const msg = ctx.message
  const chatId = ctx.chat.id

  // private chats only (groups are left by the privateOnly middleware before reaching here)
  if (ctx.chat.type !== 'private') return
  if (!isContentMessage(msg) || isCommand(msg)) return

  telegramRef ??= ctx.telegram
  collector.add(chatId, {
    messageId: msg.message_id,
    links: extractLinks(getContent(msg), { onlyJoinLinks: env.ONLY_JOIN_LINKS }),
    username: ctx.from?.username ?? null,
    userId: ctx.from?.id ?? null,
  })
}

/** Save each new link to the outbox; returns the claims (dedup via the unique index). */
export const claimLinks = async (chatId: number, items: BatchItem[]): Promise<Claim[]> => {
  const claims: Claim[] = []
  try {
    for (const item of items) {
      for (const link of item.links) {
        try {
          const row = await prisma.processedLink.create({
            data: {
              chatId: BigInt(chatId),
              link: link.key,
              display: link.display,
              username: item.username,
              userId: item.userId === null ? null : BigInt(item.userId),
            },
            select: { id: true },
          })
          claims.push({ id: row.id, key: link.key, display: link.display })
        } catch (err) {
          if (!isUniqueViolation(err)) throw err
        }
      }
    }
    return claims
  } catch (err) {
    // DB trouble: undo this batch's claims; the caller keeps the original messages
    await prisma.processedLink
      .deleteMany({ where: { id: { in: claims.map((c) => c.id) } } })
      .catch(() => {})
    throw err
  }
}

/**
 * Post one outbox link.
 * - `sent`: posted and recorded
 * - `failed`: this link was refused for good → claim released (the user can resend it)
 * - `chat-dead`: the chat blocked us / is gone → claim KEPT in the outbox (sent when the user
 *   writes again), and the caller must stop sending to this chat
 * Other failures (network, limiter gave up) keep the claim for the next start.
 */
const sendClaim = async (
  telegram: Telegram,
  chatId: number,
  claim: Claim,
  expired: ReadonlySet<string>
): Promise<SendResult> => {
  try {
    const sent = await telegram.sendMessage(chatId, claim.display)
    await prisma.processedLink.update({
      where: { id: claim.id },
      data: { messageId: sent.message_id },
    })
    // a known expired link is still sent (it's new here), but marked 👻
    if (expired.has(claim.key))
      void (await setExpiredReaction(telegram, chatId, sent.message_id, true))
    return 'sent'
  } catch (err) {
    if (isChatDead(err)) return 'chat-dead'
    console.error(`[clean] could not post ${claim.display} to ${chatId}: ${String(err)}`)
    if (isPermanent(err)) {
      await prisma.processedLink.deleteMany({ where: { id: claim.id } }).catch(() => {})
    }
    return 'failed'
  }
}

export async function processBatch(telegram: Telegram, chatId: number, items: BatchItem[]) {
  const found = items.reduce((n, item) => n + item.links.length, 0)

  // known expired / banned links are dropped right here: never sent (the user would only delete them), never recorded
  const batchKeys = [...new Set(items.flatMap((item) => item.links.map((l) => l.key)))]
  const expired = await knownExpired(batchKeys).catch(() => new Set<string>())
  const kept = expired.size
    ? items.map((item) => ({ ...item, links: item.links.filter((l) => !expired.has(l.key)) }))
    : items
  const expiredCount = found - kept.reduce((n, item) => n + item.links.length, 0)

  let claims: Claim[]
  try {
    claims = await claimLinks(chatId, kept)
  } catch (err) {
    console.error(`[clean] DB error in chat ${chatId}, batch kept:`, err)
    return
  }

  // safe now: every new link is persisted in the outbox
  for (const item of items) {
    if (item.messageId !== null) requestDelete(telegram, chatId, item.messageId)
  }
  if (found === 0) return

  const stats = { found, fresh: claims.length, expired: expiredCount }

  // queued after the deletion in the chat's FIFO lane → shows up once the originals are gone
  let status: { message_id: number } | null = null
  try {
    status = await telegram.sendMessage(chatId, processingText())
  } catch (err) {
    if (isChatDead(err)) return // links stay in the outbox until the user writes again
    console.error(`[clean] status message failed in ${chatId}: ${String(err)}`)
  }
  const statusKey = status ? `${STATUS_PREFIX}${chatId}:${status.message_id}` : null
  if (status && statusKey) {
    await setState(statusKey, { chatId, messageId: status.message_id }).catch(() => {})
    await telegram
      .editMessageText(chatId, status.message_id, undefined, foundText(stats))
      .catch((err) => console.error(`[clean] status edit failed in ${chatId}: ${String(err)}`))
  }

  // one at a time (each awaited): keeps order, never floods the chat's queue however big the
  // batch, and stops at the first sign the chat rejects us
  let failed = 0
  for (const claim of claims) {
    const result = await sendClaim(telegram, chatId, claim, expired)
    if (result === 'chat-dead') {
      console.warn(`[clean] chat ${chatId} rejected the bot; remaining links kept in the outbox`)
      if (statusKey) await clearState(statusKey).catch(() => {})
      return
    }
    if (result === 'failed') failed++
  }

  if (status && statusKey) {
    requestDelete(telegram, chatId, status.message_id)
    await clearState(statusKey).catch(() => {})
  }
  await telegram
    .sendMessage(chatId, resultText({ ...stats, failed }), { reply_markup: okKeyboard })
    .catch((err) => console.error(`[clean] result message failed in ${chatId}: ${String(err)}`))
}

/** OK button on the result message → delete it. */
export const batchActions = () => {
  bot.action(BATCH_OK, (ctx) => {
    fireAndForget(ctx.answerCbQuery(), 'batch')
    const message = ctx.callbackQuery.message
    if (message) requestDelete(ctx.telegram, message.chat.id, message.message_id)
  })
}

/** On startup: delete status messages stranded by the previous run. */
export const cleanupStaleStatuses = async (telegram: Telegram) => {
  for (const { key, value } of await listStates<{ chatId: number; messageId: number }>(
    STATUS_PREFIX
  )) {
    requestDelete(telegram, value.chatId, value.messageId)
    await clearState(key).catch(() => {})
  }
}

let resuming = false
const requested = new Set<number | 'all'>()

/**
 * Re-send links still in the outbox (crash, Telegram trouble, or a chat that blocked us and has
 * now written again). Strictly sequential — one chat after another, one link after another — so
 * a restart never produces a burst. `onlyChatId` limits it to one chat. Requests arriving while
 * a pass runs are queued, not lost.
 */
export const resumeOutbox = async (telegram: Telegram, onlyChatId?: number) => {
  telegramRef ??= telegram
  requested.add(onlyChatId ?? 'all')
  if (resuming) return
  resuming = true
  try {
    for (let next = first(requested); next !== undefined; next = first(requested)) {
      requested.delete(next)
      await resumePass(telegram, next === 'all' ? undefined : next)
    }
  } finally {
    resuming = false
  }
}

const first = <T>(set: Set<T>): T | undefined => set.values().next().value

const resumePass = async (telegram: Telegram, onlyChatId?: number) => {
  const chats = await prisma.processedLink.findMany({
    where: { messageId: null, ...(onlyChatId ? { chatId: BigInt(onlyChatId) } : {}) },
    distinct: ['chatId'],
    select: { chatId: true },
  })
  for (const { chatId: big } of chats) {
    const chatId = Number(big)
    if (limiter.isBlocked(chatId)) continue // no call at all until the user writes again
    const pending = await prisma.processedLink.findMany({
      where: { chatId: big, messageId: null },
      orderBy: { id: 'asc' },
    })
    if (pending.length) console.log(`[clean] re-sending ${pending.length} link(s) to ${chatId}`)
    const expired = await knownExpired(pending.map((d) => d.link)).catch(() => new Set<string>())
    for (const doc of pending) {
      if (expired.has(doc.link)) {
        // reported expired while waiting in the outbox: not sent
        await prisma.processedLink.deleteMany({ where: { id: doc.id } }).catch(() => {})
        continue
      }
      const result = await sendClaim(
        telegram,
        chatId,
        { id: doc.id, key: doc.link, display: doc.display },
        expired
      )
      if (result === 'chat-dead') break
    }
  }
}
