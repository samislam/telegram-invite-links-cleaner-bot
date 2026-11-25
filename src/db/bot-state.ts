/** Tiny persistent key/value store for bot state that must survive restarts. */
import { prisma } from './prisma'

export const getState = async <T>(key: string): Promise<T | null> => {
  const row = await prisma.botState.findUnique({ where: { key } })
  return row ? (JSON.parse(row.value) as T) : null
}

export const setState = async (key: string, value: unknown) => {
  const json = JSON.stringify(value)
  await prisma.botState.upsert({
    where: { key },
    create: { key, value: json },
    update: { value: json },
  })
}

export const clearState = async (key: string) => {
  await prisma.botState.deleteMany({ where: { key } })
}

/** All states whose key starts with `prefix`. */
export const listStates = async <T>(prefix: string): Promise<{ key: string; value: T }[]> => {
  const rows = await prisma.botState.findMany({ where: { key: { startsWith: prefix } } })
  return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value) as T }))
}
