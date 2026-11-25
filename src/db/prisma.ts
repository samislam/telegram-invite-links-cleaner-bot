import { PrismaLibSql } from '@prisma/adapter-libsql'
import { PrismaClient } from '../generated/prisma/client'
import { env } from '../service/validate-env'

/** SQLite via the libSQL driver adapter (Bun can't load better-sqlite3's native addon). */
export const prisma = new PrismaClient({
  adapter: new PrismaLibSql({ url: env.DATABASE_URL }),
})

/** Prisma unique-constraint violation (e.g. a link already claimed). */
export const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === 'P2002'
