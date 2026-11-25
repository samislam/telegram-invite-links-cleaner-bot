import { bot } from '../lib/bot'
import { prisma } from '../db/prisma'
import { limiter } from '../telegram/install-rate-limiter'
import { stopUsernameVerifier } from '../collector/username-verifier'

export const processTerminateListener = () => {
  const shutdown = (signal: string) => async () => {
    bot.stop(signal)
    stopUsernameVerifier()
    const dropped = limiter.stop()
    if (dropped) console.warn(`[shutdown] ${dropped} queued Telegram call(s) dropped`)
    await prisma.$disconnect().catch(() => {})
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown('SIGINT')())
  process.once('SIGTERM', () => void shutdown('SIGTERM')())

  // log instead of crashing: a crash loop (restart → burst of calls) is itself risky
  process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason))
}
