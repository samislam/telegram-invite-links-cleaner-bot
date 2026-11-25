import { bot } from '../lib/bot'

export const helpListener = () => {
  return bot.command('help', (ctx) =>
    ctx.reply(
      [
        'Send or forward me any messages that contain links (in the text, a caption, or behind a word).',
        'I keep one copy of each new link and delete everything else.',
        'Big batches are processed gradually to respect Telegram limits.',
      ].join('\n')
    )
  )
}
