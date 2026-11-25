import { bot } from '../lib/bot'
import { fireAndForget } from '../utils/fire-and-forget'
import { onCooldown } from '../utils/command-cooldown'

/** /id — replies with the chat id only (for filling in OWNER_USER_ID / CLEAN_GROUP_IDS). */
export const idListener = () => {
  return bot.command('id', (ctx) => {
    if (onCooldown(ctx.chat.id, 'id')) return
    fireAndForget(ctx.reply(String(ctx.chat.id)), 'id')
  })
}
