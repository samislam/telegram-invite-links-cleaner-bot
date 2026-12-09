import chalk from 'chalk'
import to from 'await-to-js'
import { TelegramError } from 'telegraf'
import { bot } from './lib/bot'
import { prisma } from './db/prisma'
import { headerLogs } from './service/header-logs'
import { setCommands } from './functions/set-commands'
import { helpListener } from './listeners/help.listener'
import { startListener } from './listeners/start.listener'
import { idListener } from './listeners/id.listener'
import {
  batchActions,
  cleanupStaleStatuses,
  decoupleListener,
  resumeOutbox,
} from './listeners/decouple.listener'
import { collectLinksListener } from './collector/collect-links.listener'
import { listAllPublicLinks } from './collector/list-public-links'
import { jumpReplyListener, listCommand } from './owner/list.command'
import { restoreNotification } from './owner/new-link-notification'
import { expiredActions, reportExpiredListener } from './expired/report.command'
import { registerBotListeners } from './utils/register-bot-listeners'
import { importExpiredFile } from './expired/import-file'
import { separatorListener } from './listeners/separator.listener'
import { registerMessageListeners } from './utils/register-message-listeners'
import { processTerminateListener, setLaunchPromise } from './service/process-terminate-listeners'
import { privateOnly } from './service/private-only'
import { acquireInstanceLock } from './service/instance-lock'
import { installRateLimiter, limiter } from './telegram/install-rate-limiter'

/** Wait before exiting on errors a restart can't fix, so pm2 can't crash-loop us fast. */
const FATAL_EXIT_DELAY_MS = 60_000

const exitSlowly = async (code: number) => {
  await new Promise((r) => setTimeout(r, FATAL_EXIT_DELAY_MS))
  process.exit(code)
}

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

  // exactly one instance per bot token
  const locked = await acquireInstanceLock(() => {
    console.error('[lock] another instance took over the lock — stopping')
    process.kill(process.pid, 'SIGTERM')
  })
  if (!locked) {
    console.error(`${chalk.red.bold('[Error]')} another instance of this bot is already running`)
    return exitSlowly(1)
  }

  // every Telegram call (incl. ctx.reply) goes through the rate limiter; a flood wait, slow-down
  // or blocked chat persisted by a previous run is honoured before anything is sent
  installRateLimiter()
  await limiter.start()
  processTerminateListener()

  bot.catch((error, ctx) => console.error(`[bot] error on update ${ctx.update.update_id}:`, error))
  bot.use(privateOnly) // first: groups are left, nothing else runs for them
  registerBotListeners([
    startListener,
    idListener,
    helpListener,
    listCommand,
    batchActions,
    expiredActions,
  ])
  registerMessageListeners([
    separatorListener,
    jumpReplyListener,
    reportExpiredListener,
    decoupleListener,
    collectLinksListener,
  ])

  const [cmdErr] = await to(setCommands())
  if (cmdErr) console.error('[bot] could not set commands:', cmdErr.message)

  await restoreNotification(bot.telegram)
  await cleanupStaleStatuses(bot.telegram)
  void resumeOutbox(bot.telegram)
  void importExpiredFile(bot.telegram).catch((err) =>
    console.error('[expired] import failed:', err)
  )
  void listAllPublicLinks().catch((err) =>
    console.error('[collect] listing public links failed:', err)
  )

  const launched = bot.launch(headerLogs)
  setLaunchPromise(launched)
  await launched
}

main().catch(async (err: unknown) => {
  console.error('[fatal]', err)
  // 409 = another poller on this token, 401 = bad token: restarting quickly won't help
  if (err instanceof TelegramError && (err.code === 409 || err.code === 401)) {
    return exitSlowly(1)
  }
  process.exit(1)
})
