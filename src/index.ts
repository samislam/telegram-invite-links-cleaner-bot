import chalk from 'chalk'
import to from 'await-to-js'
import { bot } from './lib/bot'
import { prisma } from './db/prisma'
import { headerLogs } from './service/header-logs'
import { setCommands } from './functions/set-commands'
import { whoamiListener } from './listeners/whoami.listener'
import { helpListener } from './listeners/help.listener'
import { startListener } from './listeners/start.listener'
import { batchActions, decoupleListener, resumeOutbox } from './listeners/decouple.listener'
import { idListener } from './listeners/id.listener'
import { collectLinksListener } from './collector/collect-links.listener'
import { startUsernameVerifier } from './collector/username-verifier'
import { listCommand } from './owner/list.command'
import { restoreNotification } from './owner/new-link-notification'
import { registerBotListeners } from './utils/register-bot-listeners'
import { registerMessageListeners } from './utils/register-message-listeners'
import { processTerminateListener } from './service/process-terminate-listeners'
import { installRateLimiter, limiter } from './telegram/install-rate-limiter'

async function main() {
  console.log(`${chalk.blueBright.bold('[info]')} opening the database...`)
  const [err] = await to(prisma.$queryRaw`SELECT 1`)
  if (err) {
    console.log(
      `${chalk.red.bold('[Error]')} Failed to open the database (did you run "bun run db:deploy"?)`,
      err.message
    )
    process.exit(1)
  }
  console.log(`${chalk.greenBright.bold('[Success]')} database ready`)

  // every Telegram call (incl. ctx.reply) now goes through the rate limiter, and a flood wait
  // persisted by a previous run is honoured before anything is sent
  installRateLimiter()
  await limiter.start()
  processTerminateListener()

  bot.catch((error, ctx) => console.error(`[bot] error on update ${ctx.update.update_id}:`, error))
  registerBotListeners([
    startListener,
    idListener,
    whoamiListener,
    helpListener,
    listCommand,
    batchActions,
  ])
  registerMessageListeners([decoupleListener, collectLinksListener])

  const [cmdErr] = await to(setCommands())
  if (cmdErr) console.error('[bot] could not set commands:', cmdErr.message)

  await restoreNotification(bot.telegram)
  await resumeOutbox(bot.telegram)
  startUsernameVerifier(bot.telegram)
  await bot.launch(headerLogs)
}
main().catch((err: unknown) => {
  console.error('[fatal] startup failed:', err)
  process.exit(1)
})
