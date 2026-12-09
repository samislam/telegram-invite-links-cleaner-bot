/**
 * Owner only: report / unreport expired links.
 *
 *   /report_expired   (or /report-expired)    + any text with links (messy is fine)
 *   /unreport_expired (or /unreport-expired)  + any text with links
 *
 * Telegram command names can't contain "-" (only a-z, 0-9, _), so the menu shows the underscore
 * form; the hyphen form typed by hand works too. Links are taken from the message entities, like
 * the cleaner does, so they're keyed the same way.
 */
import { bot } from '../lib/bot'
import { env } from '../service/validate-env'
import { extractLinks } from '../links/links'
import { isOwner } from '../owner/is-owner'
import { fireAndForget } from '../utils/fire-and-forget'
import { getContent, type MessageListener } from '../utils/register-message-listeners'
import { okKeyboard } from '../cleaner/batch-report'
import { reportExpired, unreportExpired, EXPIRED_REACTION } from './expired-links'
import {
  dismissExpiredNotification,
  EXPIRED_NOTIF_OK,
  markEverywhere,
  planMarking,
} from './expired-marker'

const COMMAND_RE = /^\/(un)?report[-_]expired(?:@\w+)?(?=\s|$)/i

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export const reportExpiredListener: MessageListener = async (ctx) => {
  if (ctx.chat.type !== 'private' || !isOwner(ctx.from?.id)) return
  const content = getContent(ctx.message)
  const text = content.text ?? content.caption ?? ''
  const match = COMMAND_RE.exec(text.trimStart())
  if (!match) return
  const unreport = !!match[1]
  const links = extractLinks(content, { onlyJoinLinks: env.ONLY_JOIN_LINKS })
  if (!links.length) {
    fireAndForget(
      ctx.reply(
        `No links found. Send /${unreport ? 'unreport' : 'report'}_expired followed by the links (any text around them is fine).`,
        {
          reply_markup: okKeyboard,
        }
      ),
      'expired'
    )
    return
  }

  if (unreport) {
    const removed = await unreportExpired(links)
    const plan = await planMarking(removed)
    fireAndForget(
      ctx.reply(
        [
          `♻️ ${plural(removed.length, 'link')} no longer known expired`,
          ...(links.length > removed.length
            ? [`${links.length - removed.length} weren't reported`]
            : []),
          ...(plan.messages
            ? [
                `Removing ${EXPIRED_REACTION} from ${plural(plan.messages, 'message')} in ${plural(plan.chats, 'chat')}…`,
              ]
            : []),
        ].join('\n'),
        { reply_markup: okKeyboard }
      ),
      'expired'
    )
    void markEverywhere(ctx.telegram, removed, false, false).catch((err) =>
      console.error('[expired] unmark failed:', err)
    )
    return
  }

  const added = await reportExpired(links)
  const plan = await planMarking(added)
  fireAndForget(
    ctx.reply(
      [
        `${EXPIRED_REACTION} ${plural(added.length, 'link')} reported as expired`,
        ...(links.length > added.length ? [`${links.length - added.length} already known`] : []),
        plan.messages
          ? `Marking ${plural(plan.messages, 'message')} in ${plural(plan.chats, 'chat')} and letting those users know…`
          : 'Nobody has these links in their chat with me yet.',
      ].join('\n'),
      { reply_markup: okKeyboard }
    ),
    'expired'
  )
  void markEverywhere(ctx.telegram, added, true, true).catch((err) =>
    console.error('[expired] mark failed:', err)
  )
}

/** "OK" on a user's expired-links notification. */
export const expiredActions = () => {
  bot.action(EXPIRED_NOTIF_OK, (ctx) => {
    fireAndForget(ctx.answerCbQuery(), 'expired')
    const message = ctx.callbackQuery.message
    if (message) void dismissExpiredNotification(ctx.telegram, message.chat.id, message.message_id)
  })
}
