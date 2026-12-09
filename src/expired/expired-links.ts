/**
 * "Known expired" links — links the owner reported as expired / banned. We can't know a link is
 * dead until someone tells us, hence "known". Keys are the same dedup keys the cleaner uses
 * (ProcessedLink.link), so t.me/joinchat/X and t.me/+X are the same link here too.
 */
import type { TelegramEmoji } from 'telegraf/types'
import { prisma } from '../db/prisma'
import type { ExtractedLink } from '../links/links'

/** Telegram only allows its fixed reaction list for bots — ❌ / ☠️ aren't on it; 👻 = "gone". */
export const EXPIRED_REACTION: TelegramEmoji = '👻'

/** Which of these keys are known expired. */
export const knownExpired = async (keys: readonly string[]): Promise<Set<string>> => {
  if (!keys.length) return new Set()
  const rows = await prisma.expiredLink.findMany({
    where: { key: { in: [...new Set(keys)] } },
    select: { key: true },
  })
  return new Set(rows.map((r) => r.key))
}

/** Mark these links known expired; returns the keys that were NOT known before. */
export const reportExpired = async (links: readonly ExtractedLink[]): Promise<string[]> => {
  const already = await knownExpired(links.map((l) => l.key))
  const added: string[] = []
  for (const link of links) {
    if (already.has(link.key)) continue
    await prisma.expiredLink.upsert({
      where: { key: link.key },
      create: { key: link.key, display: link.display },
      update: {},
    })
    added.push(link.key)
  }
  return added
}

/** No longer expired; returns the keys that were known before. */
export const unreportExpired = async (links: readonly ExtractedLink[]): Promise<string[]> => {
  const keys = [...new Set(links.map((l) => l.key))]
  const known = [...(await knownExpired(keys))]
  if (known.length) await prisma.expiredLink.deleteMany({ where: { key: { in: known } } })
  return known
}
