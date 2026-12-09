/**
 * /separator — alone: the bot posts a separator line (and the command disappears). With text (any text, line
 * breaks fine): the message stays exactly as sent — not cleaned, not processed, links in it untouched.
 */
import { fireAndForget } from '../utils/fire-and-forget'
import { requestDelete } from '../telegram/batched-deleter'
import { getContent, type MessageListener } from '../utils/register-message-listeners'

export const SEPARATOR_LINE = '━━━━━━━━━━━━━━━━━━'
const COMMAND_RE = /^\/separator(?:@\w+)?(?=\s|$)/i

export const separatorListener: MessageListener = (ctx) => {
  if (ctx.chat.type !== 'private') return
  const content = getContent(ctx.message)
  const text = (content.text ?? content.caption ?? '').trimStart()
  const match = COMMAND_RE.exec(text)
  if (!match) return
  const rest = text.slice(match[0].length).trim()
  if (!rest) {
    requestDelete(ctx.telegram, ctx.chat.id, ctx.message.message_id)
    fireAndForget(ctx.telegram.sendMessage(ctx.chat.id, SEPARATOR_LINE), 'separator')
  }
  return true // with text: left as it is; nothing else (cleaner, collector) looks at it
}
