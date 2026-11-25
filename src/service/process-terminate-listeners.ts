import { bot } from '../lib/bot'
import { prisma } from '../db/prisma'
import { limiter } from '../telegram/install-rate-limiter'
import { stopUsernameVerifier } from '../collector/username-verifier'
import { releaseInstanceLock } from './instance-lock'

let launchPromise: Promise<void> | null = null

export const setLaunchPromise = (p: Promise<void>) => {
  launchPromise = p
}

const STOP_WAIT_MS = 5_000

export const processTerminateListener = () => {
  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    try {
      bot.stop(signal)
    } catch {
      // "Bot is not running!" — e.g. stopped while still waiting out a flood pause at startup
    }
    // let polling confirm the update offset, so the last updates aren't re-delivered next start
    if (launchPromise) {
      await Promise.race([
        launchPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, STOP_WAIT_MS)),
      ])
    }
    stopUsernameVerifier()
    const dropped = limiter.stop()
    if (dropped) console.warn(`[shutdown] ${dropped} queued Telegram call(s) dropped`)
    await releaseInstanceLock()
    await prisma.$disconnect().catch(() => {})
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown('SIGINT'))
  process.once('SIGTERM', () => void shutdown('SIGTERM'))

  // log instead of crashing: a crash loop (restart → burst of calls) is itself risky
  process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason))
}
