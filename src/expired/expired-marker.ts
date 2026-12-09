/**
 * Puts (or takes off) the 👻 reaction on the bot's own messages that carry known-expired links,
 * in every user's chat, and tells each affected user ONCE.
 *
 * - Marking runs in the background, one call after another through the rate limiter (a big
 *   report never floods anyone).
 * - The user notification is a single message per chat: while one is on screen, a later report
 *   edits it with the new total instead of sending another. "OK" deletes it.
 */
import { TelegramError, type Telegram } from 'telegraf'
import { ChatBlockedError, isChatRejection } from '../telegram/rate-limiter'
import { prisma } from '../db/prisma'
import { clearState, getState, setState } from '../db/bot-state'
import { requestDelete } from '../telegram/batched-deleter'
import { EXPIRED_REACTION } from './expired-links'

export const EXPIRED_NOTIF_OK = 'expired:ok'
const NOTIF_PREFIX = 'expired-notif:'

interface NotifState {
  messageId: number
  count: number
}

/**
 * ProcessedLink.messageId for a bot message the user deleted: never reacted to / counted again. Not null —
 * null means "still in the outbox" (it would be sent again).
 */
export const MESSAGE_GONE = -1

/** The bot's sent messages carrying these links, per chat (deleted ones left out). */
const messagesWith = async (keys: readonly string[]) => {
  const byChat = new Map<number, number[]>()
  if (!keys.length) return byChat
  const rows = await prisma.processedLink.findMany({
    where: { link: { in: [...keys] }, messageId: { gt: 0 } },
    select: { chatId: true, messageId: true },
    orderBy: { id: 'asc' },
  })
  for (const r of rows) {
    const chatId = Number(r.chatId)
    let ids = byChat.get(chatId)
    if (!ids) byChat.set(chatId, (ids = []))
    ids.push(r.messageId!)
  }
  return byChat
}

/** Telegram says this message doesn't exist (the user deleted it). */
const isMessageGone = (err: unknown) =>
  err instanceof TelegramError &&
  err.code === 400 &&
  /message (to react )?not found|MESSAGE_ID_INVALID|message to react/i.test(err.description)

/**
 * React 👻 to one message (or clear its reaction):
 * - `ok`: done
 * - `gone`: the user deleted that message → remembered (never tried or counted again)
 * - `chat-dead`: the user blocked the bot / the chat is gone → stop with this chat (no notification)
 * - `failed`: anything else (tried again on a later report)
 */
export const setExpiredReaction = async (
  telegram: Telegram,
  chatId: number,
  messageId: number,
  on: boolean
): Promise<'ok' | 'gone' | 'chat-dead' | 'failed'> => {
  try {
    await telegram.setMessageReaction(
      chatId,
      messageId,
      on ? [{ type: 'emoji', emoji: EXPIRED_REACTION }] : []
    )
    return 'ok'
  } catch (err) {
    if (err instanceof ChatBlockedError || isChatRejection(err)) return 'chat-dead'
    if (isMessageGone(err)) {
      await prisma.processedLink
        .updateMany({
          where: { chatId: BigInt(chatId), messageId },
          data: { messageId: MESSAGE_GONE },
        })
        .catch(() => {})
      return 'gone'
    }
    console.warn(
      `[expired] reaction ${on ? 'on' : 'off'} failed in ${chatId}/${messageId}: ${String(err)}`
    )
    return 'failed'
  }
}

export interface MarkPlan {
  chats: number
  messages: number
}

/** How many chats / messages a report would touch (for the owner's reply). */
export const planMarking = async (keys: readonly string[]): Promise<MarkPlan> => {
  const byChat = await messagesWith(keys)
  let messages = 0
  for (const ids of byChat.values()) messages += ids.length
  return { chats: byChat.size, messages }
}

/**
 * Mark (on) or unmark (off) every message carrying these links. With `notify`, each chat that got
 * at least one new 👻 receives / updates its single notification. Sequential on purpose.
 */
export const markEverywhere = async (
  telegram: Telegram,
  keys: readonly string[],
  on: boolean,
  notify: boolean
) => {
  const byChat = await messagesWith(keys)
  for (const [chatId, ids] of byChat) {
    let marked = 0
    let dead = false
    for (const id of ids) {
      const r = await setExpiredReaction(telegram, chatId, id, on)
      if (r === 'ok') marked++
      else if (r === 'chat-dead') {
        dead = true // blocked us / chat gone: no more calls here, and no notification
        break
      }
    }
    // only messages really marked count: deleted ones aren't mentioned; nothing marked → no notification
    if (on && notify && marked > 0 && !dead) await notifyUser(telegram, chatId, marked)
  }
}

const notifText = (count: number) =>
  [
    `Found ${count} known expired/banned link${count === 1 ? '' : 's'}, ${count === 1 ? 'it has' : 'they have'} been marked with ${EXPIRED_REACTION} for you.`,
    'You can select and delete them to keep our chat clean if you want <3',
  ].join('\n')

const okKeyboard = { inline_keyboard: [[{ text: 'OK', callback_data: EXPIRED_NOTIF_OK }]] }

/** One notification per chat: edit the one on screen (new total) or send a fresh one. */
const notifyUser = async (telegram: Telegram, chatId: number, newlyMarked: number) => {
  const key = `${NOTIF_PREFIX}${chatId}`
  const current = await getState<NotifState>(key)
  if (current) {
    const count = current.count + newlyMarked
    try {
      await telegram.editMessageText(chatId, current.messageId, undefined, notifText(count), {
        reply_markup: okKeyboard,
      })
      await setState(key, { messageId: current.messageId, count })
      return
    } catch (err) {
      if (err instanceof ChatBlockedError || isChatRejection(err)) return // blocked us: nobody to tell
      // the notification itself was deleted: send a fresh one below
    }
  }
  try {
    const msg = await telegram.sendMessage(chatId, notifText(newlyMarked), {
      reply_markup: okKeyboard,
    })
    await setState(key, { messageId: msg.message_id, count: newlyMarked })
  } catch (err) {
    console.warn(`[expired] could not notify ${chatId}: ${String(err)}`)
  }
}

/** "OK" on the notification: delete it (the next report sends a fresh one). */
export const dismissExpiredNotification = async (
  telegram: Telegram,
  chatId: number,
  messageId: number
) => {
  const key = `${NOTIF_PREFIX}${chatId}`
  const current = await getState<NotifState>(key)
  if (current?.messageId === messageId) await clearState(key).catch(() => {})
  requestDelete(telegram, chatId, messageId)
}
