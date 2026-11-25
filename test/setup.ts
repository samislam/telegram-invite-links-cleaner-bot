/**
 * Test preload: a throwaway SQLite database with the real migrations applied, plus dummy env so
 * app modules can be imported. Nothing here talks to Telegram.
 */
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '@libsql/client'

const dir = mkdtempSync(join(tmpdir(), 'link-cleaner-test-'))
process.env.DATABASE_URL = `file:${join(dir, 'test.db')}`
process.env.TELEGRAM_BOT_TOKEN = 'test-token'
process.env.TELEGRAM_BOT_USERNAME = 'test_bot'
process.env.OWNER_USER_ID = '999'

const db = createClient({ url: process.env.DATABASE_URL })
const migrationsDir = join(import.meta.dir, '..', 'prisma', 'migrations')
for (const name of readdirSync(migrationsDir)
  .filter((n) => /^\d/.test(n))
  .sort()) {
  await db.executeMultiple(readFileSync(join(migrationsDir, name, 'migration.sql'), 'utf8'))
}
db.close()
