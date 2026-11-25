import { bot } from '../lib/bot'
import { fireAndForget } from '../utils/fire-and-forget'

export const whoamiListener = () => {
  return bot.command('whoami', (ctx) => {
    fireAndForget(
      ctx.reply(
        [
          `chatId: ${ctx.chat.id}`,
          `messageId: ${ctx.message.message_id}`,
          `username: ${ctx.from.username ?? null}`,
          `userId: ${ctx.from.id}`,
        ].join('\n')
      ),
      'whoami'
    )
  })
}
