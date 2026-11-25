/**
 * /list — owner-only paginated browser of links other users sent to the bot.
 *
 * Only the owner sees the command (chat-scoped command menu) and every command/button press is
 * checked against OWNER_USER_ID; anyone else gets silence (no reply = no extra API call).
 * Paging edits the same message, so the owner's chat isn't spammed.
 */
import { TelegramError, type Telegram } from 'telegraf'
import { bot } from '../lib/bot'
import { env } from '../service/validate-env'
import { prisma } from '../db/prisma'
import { requestDelete } from '../telegram/batched-deleter'
import { fireAndForget } from '../utils/fire-and-forget'
import { onCooldown } from '../utils/command-cooldown'
import { isOwner } from './is-owner'
import { LIST_CB, LIST_PAGE_SIZE, clampPage, renderListPage, type ListItem } from './list-render'
import { NOTIF_DISMISS, NOTIF_OPEN_LIST, dismissNotification } from './new-link-notification'

export const loadPage = async (page: number) => {
  const where = { status: 'verified' }
  const total = await prisma.collectedLink.count({ where })
  const p = clampPage(page, total)
  const rows = await prisma.collectedLink.findMany({
    where,
    orderBy: [{ firstSeenAt: 'desc' }, { id: 'desc' }],
    skip: p * LIST_PAGE_SIZE,
    take: LIST_PAGE_SIZE,
    include: { _count: { select: { senders: true } } },
  })
  const items: ListItem[] = rows.map((r) => ({
    display: r.display,
    kind: r.kind as ListItem['kind'],
    chatTitle: r.chatTitle,
    chatType: r.chatType,
    firstSender:
      r.firstSenderId === null
        ? null
        : {
            id: r.firstSenderId,
            firstName: r.firstSenderFirstName,
            lastName: r.firstSenderLastName,
            username: r.firstSenderUsername,
            isPremium: r.firstSenderPremium,
          },
    senderCount: r._count.senders,
    firstSeenAt: r.firstSeenAt,
  }))
  return renderListPage({ items, page: p, total, timeZone: env.OWNER_TIMEZONE })
}

const MESSAGE_OPTS = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } } as const

const sendList = async (telegram: Telegram) => {
  const { text, reply_markup } = await loadPage(0)
  await telegram.sendMessage(env.OWNER_USER_ID, text, { ...MESSAGE_OPTS, reply_markup })
}

const isNotModified = (err: unknown) =>
  err instanceof TelegramError && err.description.includes('message is not modified')

export const listCommand = () => {
  bot.command('list', (ctx) => {
    if (!isOwner(ctx.from?.id) || ctx.chat.type !== 'private') return
    if (onCooldown(ctx.chat.id, 'list')) return
    fireAndForget(sendList(ctx.telegram), 'list')
    // keep the owner's chat tidy: remove the "/list" command message itself
    requestDelete(ctx.telegram, ctx.chat.id, ctx.message.message_id)
  })

  bot.action(LIST_CB.pageRe, (ctx) => {
    if (!isOwner(ctx.from?.id)) return
    fireAndForget(ctx.answerCbQuery(), 'list')
    const message = ctx.callbackQuery.message
    if (!message) return
    const page = Number(ctx.match[1])
    fireAndForget(
      (async () => {
        const { text, reply_markup } = await loadPage(page)
        try {
          await ctx.telegram.editMessageText(message.chat.id, message.message_id, undefined, text, {
            ...MESSAGE_OPTS,
            reply_markup,
          })
        } catch (err) {
          if (!isNotModified(err)) throw err // Refresh with nothing new is fine
        }
      })(),
      'list'
    )
  })

  bot.action(LIST_CB.close, (ctx) => {
    if (!isOwner(ctx.from?.id)) return
    fireAndForget(ctx.answerCbQuery(), 'list')
    const message = ctx.callbackQuery.message
    if (message) requestDelete(ctx.telegram, message.chat.id, message.message_id)
  })

  bot.action(LIST_CB.noop, (ctx) => {
    if (!isOwner(ctx.from?.id)) return
    fireAndForget(ctx.answerCbQuery(), 'list')
  })

  bot.action(NOTIF_DISMISS, (ctx) => {
    if (!isOwner(ctx.from?.id)) return
    fireAndForget(ctx.answerCbQuery(), 'notify')
    fireAndForget(
      dismissNotification(ctx.telegram, ctx.callbackQuery.message?.message_id),
      'notify'
    )
  })

  bot.action(NOTIF_OPEN_LIST, (ctx) => {
    if (!isOwner(ctx.from?.id)) return
    fireAndForget(ctx.answerCbQuery(), 'notify')
    fireAndForget(
      dismissNotification(ctx.telegram, ctx.callbackQuery.message?.message_id),
      'notify'
    )
    fireAndForget(sendList(ctx.telegram), 'list')
  })
}
