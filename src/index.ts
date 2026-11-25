import chalk from 'chalk'
import to from 'await-to-js'
import { bot } from './lib/bot'
import { connectDb } from './db/connect-db'
import { headerLogs } from './service/header-logs'
import { setCommands } from './functions/set-commands'
import { whoamiListener } from './listeners/whoami.listener'
import { helpListener } from './listeners/help.listener'
import { startListener } from './listeners/start.listener'
import { decoupleListener, releaseStaleClaims } from './listeners/decouple.listener'
import {
  resumePendingSpyLinks,
  spyInviteLinksListener,
} from './listeners/spy-invite-links.listener'
import { registerBotListeners } from './utils/register-bot-listeners'
import { registerMessageListeners } from './utils/register-message-listeners'
import { processTerminateListener } from './service/process-terminate-listeners'
import { installRateLimiter, limiter } from './telegram/install-rate-limiter'

async function main() {
  console.log(`${chalk.blueBright.bold('[info]')} connecting to the database...`)
  const [err] = await to(connectDb())
  if (err) {
    console.log(`${chalk.red.bold('[Error]')} Failed to connect to the database!`, err.message)
    process.exit(1)
  }
  console.log(`${chalk.greenBright.bold('[Success]')} connected`)

  // every Telegram call (incl. ctx.reply) now goes through the rate limiter, and a flood wait
  // persisted by a previous run is honoured before anything is sent
  installRateLimiter()
  await limiter.start()
  processTerminateListener()

  await releaseStaleClaims()

  bot.catch((error, ctx) => console.error(`[bot] error on update ${ctx.update.update_id}:`, error))
  registerBotListeners([startListener, whoamiListener, helpListener])
  registerMessageListeners([decoupleListener, spyInviteLinksListener])

  const [cmdErr] = await to(setCommands())
  if (cmdErr) console.error('[bot] could not set commands:', cmdErr.message)

  void resumePendingSpyLinks(bot.telegram)
  await bot.launch(headerLogs)
}
main()
