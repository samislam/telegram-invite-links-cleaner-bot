/**
 * Username lookups were removed (Telegram's most limited call, and a 429 on it once froze the bot): public
 * t.me/name links are listed as they are. On start, links left "pending" (waiting for a lookup) or "rejected" (a
 * lookup said person / bot) are listed too, and the lookup's leftover state is dropped. Idempotent.
 */
import { prisma } from '../db/prisma'
import { clearState } from '../db/bot-state'

export const listAllPublicLinks = async () => {
  const { count } = await prisma.collectedLink.updateMany({
    where: { status: { not: 'verified' } },
    data: { status: 'verified', nextCheckAt: null },
  })
  if (count) console.log(`[collect] ${count} public link(s) listed (no username lookups any more)`)
  await clearState('verifier-calls').catch(() => {})
  await clearState('verifier-paused-until').catch(() => {})
}
