import { bot } from '../lib/bot'

const COMMANDS = [
  { command: 'start', description: 'Start the bot' },
  { command: 'help', description: 'Get help about the bot' },
  { command: 'whoami', description: 'See what the bot knows about you' },
]

/** Only calls setMyCommands when the list actually changed (avoids a write on every restart). */
export const setCommands = async () => {
  const current = await bot.telegram.getMyCommands()
  const same =
    current.length === COMMANDS.length &&
    current.every((c, i) => c.command === COMMANDS[i]!.command && c.description === COMMANDS[i]!.description)
  if (!same) await bot.telegram.setMyCommands(COMMANDS)
}
