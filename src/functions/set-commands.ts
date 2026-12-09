import type { BotCommand, BotCommandScope } from 'telegraf/types'
import { bot } from '../lib/bot'
import { env } from '../service/validate-env'
import { ownerEnabled } from '../owner/is-owner'

const PUBLIC_COMMANDS: BotCommand[] = [
  { command: 'start', description: 'Start the bot' },
  { command: 'help', description: 'Get help about the bot' },
  { command: 'id', description: 'Show this chat id' },
  {
    command: 'separator',
    description: 'A separator line — or send text after it to keep that text as is',
  },
]

/** Only the owner's chat gets /list in its command menu. */
const OWNER_COMMANDS: BotCommand[] = [
  { command: 'list', description: 'Links people sent to the bot' },
  { command: 'report_expired', description: 'Report expired links (send them after it)' },
  { command: 'unreport_expired', description: 'Take links off the expired list' },
  ...PUBLIC_COMMANDS,
]

const same = (a: BotCommand[], b: BotCommand[]) =>
  a.length === b.length &&
  a.every((c, i) => c.command === b[i].command && c.description === b[i].description)

/** Only calls setMyCommands when a list actually changed (no writes on every restart). */
const sync = async (commands: BotCommand[], scope?: BotCommandScope) => {
  const current = await bot.telegram.getMyCommands(scope ? { scope } : {})
  if (!same(current, commands)) await bot.telegram.setMyCommands(commands, scope ? { scope } : {})
}

export const setCommands = async () => {
  await sync(PUBLIC_COMMANDS)
  if (ownerEnabled()) {
    try {
      await sync(OWNER_COMMANDS, { type: 'chat', chat_id: env.OWNER_USER_ID })
    } catch (err) {
      // fails until the owner has pressed /start on the bot
      console.warn(
        `[bot] could not set the owner's command menu (press /start first): ${String(err)}`
      )
    }
  }
}
