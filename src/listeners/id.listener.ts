import { bot } from '../lib/bot'
import { fireAndForget } from '../utils/fire-and-forget'

/** /id — replies with the chat id only (for filling in OWNER_USER_ID / CLEAN_GROUP_IDS). */
export const idListener = () => {
  return bot.command('id', (ctx) => {
    fireAndForget(ctx.reply(String(ctx.chat.id)), 'id')
  })
}
