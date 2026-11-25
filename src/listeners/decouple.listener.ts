import type { Telegram } from 'telegraf'
import { env, cleanGroupIds } from '../service/validate-env'
import ProcessedLink from '../db/links.schema'
import { extractLinks, type ExtractedLink } from '../links/links'
import { requestDelete } from '../telegram/batched-deleter'
import {
  getContent,
  isCommand,
  isContentMessage,
  type MessageListener,
} from '../utils/register-message-listeners'

interface Claim {
  id: unknown
  link: ExtractedLink
}

const isDuplicateKeyError = (err: unknown) => (err as { code?: number })?.code === 11000

/**
 * Cleans a chat: every NEW link in a message is re-posted by the bot as its own message, then the
 * original message is deleted. Duplicates and messages without links are just deleted.
 *
 * Safety: the original is deleted only after all its new links were posted; if any post fails,
 * the original is kept (so nothing is lost) and the failed links are released for a retry.
 */
export const decoupleListener: MessageListener = async (ctx) => {
  const msg = ctx.message
  const chatId = ctx.chat.id

  // groups are only cleaned when explicitly allowed — otherwise the bot would wipe every
  // message in any group it's admin in
  if (ctx.chat.type !== 'private' && !cleanGroupIds.has(chatId)) return
  if (!isContentMessage(msg) || isCommand(msg)) return

  const links = extractLinks(getContent(msg), { onlyJoinLinks: env.ONLY_JOIN_LINKS })

  // atomically claim each link (unique index) — no exists()/save() race between messages
  const claims: Claim[] = []
  try {
    for (const link of links) {
      try {
        const doc = await ProcessedLink.create({
          chatId,
          link: link.key,
          display: link.display,
          username: ctx.from?.username ?? null,
          userId: ctx.from?.id ?? null,
          messageId: null,
        })
        claims.push({ id: doc._id, link })
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err
      }
    }
  } catch (err) {
    // DB trouble: release what we claimed and leave the original message alone
    await ProcessedLink.deleteMany({ _id: { $in: claims.map((c) => c.id) } }).catch(() => {})
    console.error(`[clean] DB error in chat ${chatId}, message kept:`, err)
    return
  }

  // don't await: delivery is paced by the rate limiter and may take a while
  void deliver(ctx.telegram, chatId, msg.message_id, claims)
}

async function deliver(telegram: Telegram, chatId: number, originalId: number, claims: Claim[]) {
  // all sends enter the chat's FIFO queue at once → posted in order, paced
  const results = await Promise.allSettled(
    claims.map((c) => telegram.sendMessage(chatId, c.link.display))
  )

  let failed = 0
  await Promise.all(
    results.map(async (result, i) => {
      const claim = claims[i]!
      try {
        if (result.status === 'fulfilled') {
          await ProcessedLink.updateOne({ _id: claim.id }, { messageId: result.value.message_id })
        } else {
          failed++
          await ProcessedLink.deleteOne({ _id: claim.id })
          console.error(`[clean] could not post ${claim.link.display}: ${String(result.reason)}`)
        }
      } catch (err) {
        console.error('[clean] DB error while recording delivery:', err)
      }
    })
  )

  if (failed === 0) requestDelete(telegram, chatId, originalId)
  else console.warn(`[clean] kept message ${originalId} in ${chatId}: ${failed} link(s) not posted`)
}

/**
 * Claims left without a bot message (process stopped mid-delivery) are released at startup. Their
 * original messages were never deleted, so the user can simply resend them.
 */
export const releaseStaleClaims = async () => {
  const { deletedCount } = await ProcessedLink.deleteMany({ messageId: null })
  if (deletedCount) console.log(`[clean] released ${deletedCount} undelivered link claim(s)`)
}
