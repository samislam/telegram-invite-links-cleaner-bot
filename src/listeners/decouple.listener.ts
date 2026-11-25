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
import { env, cleanGroupIds } from '../service/validate-env'
import { prisma, isUniqueViolation } from '../db/prisma'
import { clearState, listStates, setState } from '../db/bot-state'
import { extractLinks, type ExtractedLink } from '../links/links'
import { requestDelete } from '../telegram/batched-deleter'
import { BatchCollector } from '../cleaner/batch-collector'
import {
  BATCH_OK,
  foundText,
  okKeyboard,
  processingText,
  resultText,
} from '../cleaner/batch-report'
import { fireAndForget } from '../utils/fire-and-forget'
import {
  getContent,
  isCommand,
  isContentMessage,
  type MessageListener,
} from '../utils/register-message-listeners'

export interface BatchItem {
  messageId: number
  links: ExtractedLink[]
  username: string | null
  userId: number | null
}

interface Claim {
  id: number
  display: string
}

const STATUS_PREFIX = 'batch-status:'

/** Telegram refused this specific message for good (bad request / blocked) — don't retry. */
const isPermanent = (err: unknown) =>
  err instanceof TelegramError && err.code >= 400 && err.code < 500 && err.code !== 429

let telegramRef: Telegram | null = null

const collector = new BatchCollector<BatchItem>({
  idleMs: env.BATCH_IDLE_MS,
  maxWaitMs: env.BATCH_MAX_WAIT_MS,
  run: (chatId, items) => processBatch(telegramRef!, chatId, items),
})

export const decoupleListener: MessageListener = (ctx) => {
  const msg = ctx.message
  const chatId = ctx.chat.id

  // groups are only cleaned when explicitly allowed — otherwise the bot would wipe every
  // message in any group it's admin in
  if (ctx.chat.type !== 'private' && !cleanGroupIds.has(chatId)) return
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
          claims.push({ id: row.id, display: link.display })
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

/** Post one outbox link. Returns false if it failed for good (claim released). */
const sendClaim = async (telegram: Telegram, chatId: number, claim: Claim) => {
  try {
    const sent = await telegram.sendMessage(chatId, claim.display)
    await prisma.processedLink.update({
      where: { id: claim.id },
      data: { messageId: sent.message_id },
    })
    return true
  } catch (err) {
    console.error(`[clean] could not post ${claim.display} to ${chatId}: ${String(err)}`)
    // permanent → release so the user can resend; otherwise it stays in the outbox and is
    // re-sent on the next start
    if (isPermanent(err)) {
      await prisma.processedLink.deleteMany({ where: { id: claim.id } }).catch(() => {})
    }
    return false
  }
}

export async function processBatch(telegram: Telegram, chatId: number, items: BatchItem[]) {
  const found = items.reduce((n, item) => n + item.links.length, 0)

  let claims: Claim[]
  try {
    claims = await claimLinks(chatId, items)
  } catch (err) {
    console.error(`[clean] DB error in chat ${chatId}, batch kept:`, err)
    return
  }

  // safe now: every new link is persisted in the outbox
  for (const item of items) requestDelete(telegram, chatId, item.messageId)
  if (found === 0) return

  const stats = { found, fresh: claims.length }

  // queued after the deletion in the chat's FIFO lane → shows up once the originals are gone
  const status = await telegram.sendMessage(chatId, processingText()).catch((err) => {
    console.error(`[clean] status message failed in ${chatId}: ${String(err)}`)
    return null
  })
  const statusKey = status ? `${STATUS_PREFIX}${chatId}:${status.message_id}` : null
  if (status && statusKey) {
    await setState(statusKey, { chatId, messageId: status.message_id }).catch(() => {})
    await telegram
      .editMessageText(chatId, status.message_id, undefined, foundText(stats))
      .catch((err) => console.error(`[clean] status edit failed in ${chatId}: ${String(err)}`))
  }

  // one at a time: keeps order and never floods the chat's queue, however big the batch
  let failed = 0
  for (const claim of claims) {
    if (!(await sendClaim(telegram, chatId, claim))) failed++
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

/**
 * On startup: delete status messages stranded by the previous run, then re-send every link still
 * in the outbox (in order, per chat, paced).
 */
export const resumeOutbox = async (telegram: Telegram) => {
  telegramRef ??= telegram
  for (const { key, value } of await listStates<{ chatId: number; messageId: number }>(
    STATUS_PREFIX
  )) {
    requestDelete(telegram, value.chatId, value.messageId)
    await clearState(key).catch(() => {})
  }

  const pending = await prisma.processedLink.findMany({
    where: { messageId: null },
    orderBy: { id: 'asc' },
  })
  if (!pending.length) return
  console.log(`[clean] re-sending ${pending.length} unsent link(s) from the outbox`)

  const byChat = new Map<number, Claim[]>()
  for (const doc of pending) {
    const chatId = Number(doc.chatId)
    const list = byChat.get(chatId) ?? []
    list.push({ id: doc.id, display: doc.display })
    byChat.set(chatId, list)
  }
  for (const [chatId, claims] of byChat) {
    void (async () => {
      for (const claim of claims) await sendClaim(telegram, chatId, claim)
    })()
  }
}
