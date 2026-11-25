/**
 * Collects group/channel links that OTHER users send to the bot into CollectedLink (one row per
 * link, globally). Pure DB work — the only Telegram call is the (deduplicated) owner
 * notification. Public t.me/name links are verified in the background before they count.
 */
import type { User } from 'telegraf/types'
import { prisma, isUniqueViolation } from '../db/prisma'
import { extractChatLinks, type ChatLink } from '../links/links'
import { isOwner, ownerEnabled } from '../owner/is-owner'
import { notifyOwnerNewLink } from '../owner/new-link-notification'
import { getContent, type MessageListener } from '../utils/register-message-listeners'
import { wakeUsernameVerifier } from './username-verifier'

/** Returns true when this call created the row (a link never seen before). */
export const recordLink = async (link: ChatLink, from: User): Promise<boolean> => {
  const userId = BigInt(from.id)
  try {
    await prisma.collectedLink.create({
      data: {
        key: link.key,
        display: link.display,
        kind: link.kind,
        username: link.username,
        status: link.kind === 'public' ? 'pending' : 'verified',
        firstSenderId: userId,
        firstSenderFirstName: from.first_name,
        firstSenderLastName: from.last_name,
        firstSenderUsername: from.username,
        firstSenderPremium: from.is_premium ?? null,
        senders: { create: { userId } },
      },
    })
    return true
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
  }

  // seen before: bump counters and remember this sender (once)
  const row = await prisma.collectedLink.update({
    where: { key: link.key },
    data: { sendCount: { increment: 1 }, lastSeenAt: new Date() },
    select: { id: true },
  })
  await prisma.collectedLinkSender.upsert({
    where: { linkId_userId: { linkId: row.id, userId } },
    create: { linkId: row.id, userId },
    update: {},
  })
  return false
}

export const collectLinksListener: MessageListener = async (ctx) => {
  if (!ownerEnabled()) return
  const from = ctx.from
  if (!from || from.is_bot || isOwner(from.id)) return

  const links = extractChatLinks(getContent(ctx.message))
  let newVerified = false
  let newPending = false
  for (const link of links) {
    try {
      if (!(await recordLink(link, from))) continue
      if (link.kind === 'public') newPending = true
      else newVerified = true
    } catch (err) {
      console.error('[collect] DB error:', err)
    }
  }
  if (newVerified) notifyOwnerNewLink(ctx.telegram)
  if (newPending) wakeUsernameVerifier()
}
