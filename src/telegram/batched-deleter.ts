/**
 * Batches message deletions per chat into `deleteMessages` (up to 100 ids per request) instead
 * of one `deleteMessage` call per message — far fewer API calls when a user forwards a burst.
 *
 * The batch request takes its place in the chat's rate-limited queue immediately, but collects
 * its ids only when it actually runs, so everything requested while it waited goes in one call.
 */
import type { Telegram } from 'telegraf'
import { scheduleLazyCall } from './install-rate-limiter'

const MAX_IDS_PER_CALL = 100

const pending = new Map<number, Set<number>>()
const flushQueued = new Set<number>()

export const requestDelete = (telegram: Telegram, chatId: number, messageId: number) => {
  let ids = pending.get(chatId)
  if (!ids) pending.set(chatId, (ids = new Set()))
  ids.add(messageId)
  if (!flushQueued.has(chatId)) queueFlush(telegram, chatId)
}

const queueFlush = (telegram: Telegram, chatId: number) => {
  flushQueued.add(chatId)
  scheduleLazyCall<true>(telegram, 'deleteMessages', chatId, () => {
    flushQueued.delete(chatId)
    const ids = pending.get(chatId)
    if (!ids?.size) return null
    const batch = [...ids].slice(0, MAX_IDS_PER_CALL)
    for (const id of batch) ids.delete(id)
    if (ids.size) queueFlush(telegram, chatId)
    else pending.delete(chatId)
    return { chat_id: chatId, message_ids: batch }
  }).catch((err) => {
    // the job may have been rejected WITHOUT running (queue full, chat blocked, shutdown): clear
    // the flag so later deletions for this chat aren't stuck behind a flush that never comes
    flushQueued.delete(chatId)
    // e.g. older than 48 h, chat blocked — nothing to retry
    console.error(`[delete] failed in chat ${chatId}: ${String(err)}`)
  })
}
