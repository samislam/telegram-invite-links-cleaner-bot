import { bot } from '../lib/bot'
import { fireAndForget } from '../utils/fire-and-forget'
import { onCooldown } from '../utils/command-cooldown'

export const helpListener = () => {
  return bot.command('help', (ctx) => {
    if (onCooldown(ctx.chat.id, 'help')) return
    fireAndForget(
      ctx.reply(
        [
          'Send or forward me any messages that contain links (in the text, a caption, or behind a word).',
          'I keep one copy of each new link and delete everything else.',
          'Every now and then I mark links known to be expired or banned with 👻 (and let you know once), so you can delete them.',
          'Big batches are processed gradually to respect Telegram limits.',
        ].join('\n')
      ),
      'help'
    )
  })
}
