import { bot } from '../lib/bot'
import type { Message, MessageEntity, Update } from 'telegraf/types'
import type { Context, NarrowedContext } from 'telegraf'

export type MessageContext = NarrowedContext<Context<Update>, Update.MessageUpdate<Message>>

/**
 * A message listener. It must return quickly: Telegraf's polling loop waits for every handler
 * of a batch before fetching the next one, so listeners only claim work and enqueue API calls
 * (the rate limiter sends them) — they never wait for delivery.
 */
export type MessageListener = (ctx: MessageContext) => Promise<void | boolean> | void | boolean

export interface MessageContent {
  text?: string
  entities?: MessageEntity[]
  caption?: string
  caption_entities?: MessageEntity[]
}

/** Keys that mark a user-content message (as opposed to service messages like joins/pins). */
const CONTENT_KEYS = [
  'text',
  'photo',
  'video',
  'document',
  'animation',
  'audio',
  'voice',
  'sticker',
  'video_note',
  'poll',
  'contact',
  'location',
  'venue',
  'dice',
  'story',
  'paid_media',
] as const

export const isContentMessage = (msg: Message) => CONTENT_KEYS.some((k) => k in msg)

export const getContent = (msg: Message): MessageContent => msg as MessageContent

/** `/command` messages belong to command handlers and are never cleaned. */
export const isCommand = (msg: Message) => {
  const first = getContent(msg).entities?.[0]
  return first?.type === 'bot_command' && first.offset === 0
}

/** Wire up ONE bot.on('message') that fans out into all listeners. */
export function registerMessageListeners(listeners: MessageListener[]) {
  bot.on('message', async (ctx) => {
    for (const fn of listeners) {
      try {
        if ((await fn(ctx)) === true) break // handled: the remaining listeners don't see it
      } catch (err) {
        console.error('Error in message listener:', err)
      }
    }
  })
}
