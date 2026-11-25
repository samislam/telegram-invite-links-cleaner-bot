/**
 * The bot works in private chats only. When it finds itself in a group (or channel), it posts a
 * 3-line goodbye in groups (not channels — that would broadcast to every subscriber) and leaves.
 * Everything else from non-private chats is ignored, so nobody can make it talk in a group.
 *
 * Anti-abuse: a chat that re-adds the bot within GOODBYE_COOLDOWN_MS gets a silent leave, so
 * repeatedly adding the bot can't be used to farm messages out of it.
 */
import type { Context, MiddlewareFn } from 'telegraf'
import { env } from './validate-env'
import { fireAndForget } from '../utils/fire-and-forget'
import { limiter } from '../telegram/install-rate-limiter'
import { resumeOutbox } from '../listeners/decouple.listener'

const GOODBYE_COOLDOWN_MS = 60 * 60_000

/** chatId → when we last said goodbye there. */
const recentlyLeft = new Map<number, number>()

export const goodbyeText = (botUsername: string) =>
  [
    '👋 I only work in private chats, so I’m leaving this group.',
    'I clean up Telegram links: one copy of each, no duplicates.',
    `Use me here: https://t.me/${botUsername}`,
  ].join('\n')

export const privateOnly: MiddlewareFn<Context> = async (ctx, next) => {
  const chat = ctx.chat
  if (!chat) return next()
  if (chat.type === 'private') {
    // the user blocked the bot: stop calling them right now, before even hitting a 403
    if (ctx.myChatMember?.new_chat_member.status === 'kicked') {
      limiter.block(chat.id)
      return
    }
    // any other update from a private chat means the user (again) accepts messages from the
    // bot: lift a block and deliver whatever was held for them
    if (limiter.unblock(chat.id)) fireAndForget(resumeOutbox(ctx.telegram, chat.id), 'outbox')
    return next()
  }

  // our own "left/kicked" event: we're already out — nothing to do
  const status = ctx.myChatMember?.new_chat_member.status
  if (status === 'left' || status === 'kicked') return

  const now = Date.now()
  for (const [id, at] of recentlyLeft) if (now - at > GOODBYE_COOLDOWN_MS) recentlyLeft.delete(id)
  const sayGoodbye = !recentlyLeft.has(chat.id) && chat.type !== 'channel'
  if (recentlyLeft.has(chat.id) && status === undefined) return // stray update after leaving
  recentlyLeft.set(chat.id, now)

  console.log(`[groups] leaving ${chat.type} ${chat.id}`)
  fireAndForget(
    (async () => {
      if (sayGoodbye) {
        // may fail (no permission to post) — leave anyway
        await ctx.telegram
          .sendMessage(chat.id, goodbyeText(env.TELEGRAM_BOT_USERNAME), {
            link_preview_options: { is_disabled: true },
          })
          .catch(() => {})
      }
      await ctx.telegram.leaveChat(chat.id)
    })(),
    'groups'
  )
}
