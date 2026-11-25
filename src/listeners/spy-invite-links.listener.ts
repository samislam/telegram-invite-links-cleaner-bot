import type { Telegram } from 'telegraf'
import { env } from '../service/validate-env'
import ProcessedSpyLink from '../db/spy-link.schema'
import { extractLinks } from '../links/links'
import { getContent, type MessageListener } from '../utils/register-message-listeners'

const isDuplicateKeyError = (err: unknown) => (err as { code?: number })?.code === 11000

const spyEnabled = () => env.SPY_ENABLED && env.SPY_GROUP_ID !== 0

/** Collects Telegram join links sent by anyone but the owner into the hub group (once each). */
export const spyInviteLinksListener: MessageListener = async (ctx) => {
  if (!spyEnabled()) return
  if (ctx.from?.id === env.OWNER_USER_ID) return
  if (ctx.chat.id === env.SPY_GROUP_ID) return

  const links = extractLinks(getContent(ctx.message), { onlyJoinLinks: true })
  for (const link of links) {
    try {
      // claim first (unique index); only a first-time claim gets posted
      await ProcessedSpyLink.create({
        spyGroupId: env.SPY_GROUP_ID,
        link: link.key,
        display: link.display,
        forwardedAt: null,
      })
    } catch (err) {
      if (!isDuplicateKeyError(err)) console.error('[spy] DB error:', err)
      continue
    }
    void forward(ctx.telegram, link.key, link.display)
  }
}

async function forward(telegram: Telegram, key: string, display: string) {
  try {
    await telegram.sendMessage(env.SPY_GROUP_ID, `🔗 ${display}`)
    await ProcessedSpyLink.updateOne(
      { spyGroupId: env.SPY_GROUP_ID, link: key },
      { forwardedAt: new Date() }
    )
  } catch (err) {
    console.error(`[spy] could not forward ${display}: ${String(err)}`)
    // release the claim so the link can be collected again later
    await ProcessedSpyLink.deleteOne({ spyGroupId: env.SPY_GROUP_ID, link: key }).catch(() => {})
  }
}

/** Re-queue links that were claimed but not yet posted when the process last stopped. */
export const resumePendingSpyLinks = async (telegram: Telegram) => {
  if (!spyEnabled()) return
  const pending = await ProcessedSpyLink.find({
    spyGroupId: env.SPY_GROUP_ID,
    forwardedAt: null,
  }).lean()
  if (!pending.length) return
  console.log(`[spy] resuming ${pending.length} pending link(s)`)
  for (const doc of pending) void forward(telegram, doc.link, doc.display ?? `https://${doc.link}`)
}
