/**
 * Single-instance lock in the database. Two processes on the same bot token conflict (409 on
 * polling) and would double every outbox send and startup call — so a second instance refuses
 * to start. The holder refreshes a heartbeat; a lock whose heartbeat is older than STALE_MS
 * (crashed holder) can be taken over.
 */
import { hostname } from 'node:os'
import { prisma } from '../db/prisma'

const KEY = 'instance-lock'
const HEARTBEAT_MS = 10_000
const STALE_MS = 45_000

const me = `${hostname()}:${process.pid}:${Date.now()}`
let timer: ReturnType<typeof setInterval> | null = null

const tryClaim = async (): Promise<boolean> => {
  const now = Date.now()
  const value = JSON.stringify({ id: me, heartbeatAt: now })
  await prisma.$executeRaw`INSERT OR IGNORE INTO "BotState" ("key", "value") VALUES (${KEY}, '{"id":"","heartbeatAt":0}')`
  const updated = await prisma.$executeRaw`
    UPDATE "BotState" SET "value" = ${value}
    WHERE "key" = ${KEY}
      AND (json_extract("value", '$.id') = ${me} OR json_extract("value", '$.heartbeatAt') < ${now - STALE_MS})`
  return updated === 1
}

/** Returns false if another live instance holds the lock. */
export const acquireInstanceLock = async (onLost: () => void): Promise<boolean> => {
  if (!(await tryClaim())) return false
  timer = setInterval(() => {
    tryClaim()
      .then((ok) => {
        if (!ok) onLost()
      })
      .catch((err) => console.error('[lock] heartbeat failed:', err))
  }, HEARTBEAT_MS)
  return true
}

export const releaseInstanceLock = async () => {
  if (timer) clearInterval(timer)
  timer = null
  await prisma.$executeRaw`
    UPDATE "BotState" SET "value" = '{"id":"","heartbeatAt":0}'
    WHERE "key" = ${KEY} AND json_extract("value", '$.id') = ${me}`.catch(() => {})
}
