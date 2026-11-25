/**
 * Collects group/channel links that OTHER users send to the bot into CollectedLink (one doc per
 * link, globally). Pure DB work — the only Telegram call is the (deduplicated) owner
 * notification. Public t.me/name links are verified in the background before they count.
 */
import type { User } from 'telegraf/types'
import CollectedLink, { type ISender } from '../db/collected-link.schema'
import { extractChatLinks, type ChatLink } from '../links/links'
import { isOwner, ownerEnabled } from '../owner/is-owner'
import { notifyOwnerNewLink } from '../owner/new-link-notification'
import { getContent, type MessageListener } from '../utils/register-message-listeners'
import { wakeUsernameVerifier } from './username-verifier'

const isDuplicateKeyError = (err: unknown) => (err as { code?: number })?.code === 11000

const toSender = (u: User): ISender => ({
  id: u.id,
  firstName: u.first_name,
  lastName: u.last_name,
  username: u.username,
  languageCode: u.language_code,
  isPremium: u.is_premium,
})

/** Upsert; returns true when this call created the document (a link never seen before). */
const recordLink = async (link: ChatLink, from: User): Promise<boolean> => {
  const now = new Date()
  const update = {
    $setOnInsert: {
      display: link.display,
      kind: link.kind,
      username: link.username,
      status: link.kind === 'public' ? 'pending' : 'verified',
      firstSender: toSender(from),
      firstSeenAt: now,
      checkAttempts: 0,
      checkedAt: null,
      nextCheckAt: null,
    },
    $set: { lastSeenAt: now },
    $inc: { sendCount: 1 },
    $addToSet: { senderIds: from.id },
  }
  for (let attempt = 0; ; attempt++) {
    try {
      const previous = await CollectedLink.findOneAndUpdate({ key: link.key }, update, {
        upsert: true,
        new: false,
        // all insert fields are explicit above; schema defaults would collide with $inc/$addToSet
        setDefaultsOnInsert: false,
      }).lean()
      return previous === null
    } catch (err) {
      // two concurrent first-sends of the same link: the loser retries as a plain update
      if (isDuplicateKeyError(err) && attempt === 0) continue
      throw err
    }
  }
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
