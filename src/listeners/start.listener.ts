import { bot } from '../lib/bot'
import { env } from '../service/validate-env'
import { fireAndForget } from '../utils/fire-and-forget'
import { onCooldown } from '../utils/command-cooldown'

export const startListener = () => {
  return bot.start((ctx) => {
    if (onCooldown(ctx.chat.id, 'start')) return
    const what = env.ONLY_JOIN_LINKS ? 'Telegram invite links' : 'links'
    const message = [
      '*Hello!*',
      '',
      `*It's easy to get started! Send me ${what} and I'll make sure:*`,
      '',
      '- No duplicate links exist in our chat',
      '- No non-link messages stay in our chat',
      '- Links in one message are split into separate messages',
      '- The original forwarder is removed',
      '- Links known to be expired or banned get marked with 👻 every now and then, so you can spot and delete them',
      '',
      '*Practical steps:*',
      '',
      '1- Send me links here, or forward messages that contain them',
      "2- That's it, I'll do the rest!",
      '',
      '_Big batches are processed gradually to respect Telegram limits._',
    ].join('\n')

    fireAndForget(ctx.reply(message, { parse_mode: 'Markdown' }), 'start')
  })
}
