/**
 * /list — owner-only paginated browser of links other users sent to the bot.
 *
 * Only the owner sees the command (chat-scoped command menu) and every command/button press is
 * checked against OWNER_USER_ID; anyone else gets silence (no reply = no extra API call).
 * Paging edits the same message, so the owner's chat isn't spammed.
 *
 * "📤 Process this page" = as if the owner copied the page and pasted it to the bot: its links go
 * through the cleaner in the owner's chat (new ones sent, duplicates skipped, the usual result
 * message). A page whose links are all already in the owner's chat shows ✅ and no button.
 */
import { TelegramError, type Telegram } from 'telegraf'
import { bot } from '../lib/bot'
import { env } from '../service/validate-env'
import { prisma } from '../db/prisma'
import { requestDelete } from '../telegram/batched-deleter'
import { fireAndForget } from '../utils/fire-and-forget'
import { onCooldown } from '../utils/command-cooldown'
import { extractLinks, normalizeUrl, type ExtractedLink } from '../links/links'
import { processBatch } from '../listeners/decouple.listener'
import { isOwner } from './is-owner'
import {
  LIST_CB,
  LIST_PAGE_SIZE,
  clampPage,
  renderListPage,
  totalPages,
  type ListItem,
} from './list-render'
import { getContent, type MessageListener } from '../utils/register-message-listeners'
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
  const keys = pageLinks(rows.map((r) => r.display)).map((l) => l.key)
  const inChat = keys.length
    ? await prisma.processedLink.count({
        where: { chatId: BigInt(env.OWNER_USER_ID), link: { in: keys } },
      })
    : 0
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
  return renderListPage({
    items,
    page: p,
    total,
    timeZone: env.OWNER_TIMEZONE,
    processed: inChat >= keys.length,
    firstOpen: await firstOpenPage(),
  })
}

/**
 * The first page (from the newest) that still has a link not in the owner's chat — where to carry on.
 * -1 when every page is processed.
 */
const firstOpenPage = async (): Promise<number> => {
  const rows = await prisma.collectedLink.findMany({
    where: { status: 'verified' },
    orderBy: [{ firstSeenAt: 'desc' }, { id: 'desc' }],
    select: { display: true },
  })
  if (!rows.length) return -1
  const inChat = new Set(
    (
      await prisma.processedLink.findMany({
        where: { chatId: BigInt(env.OWNER_USER_ID) },
        select: { link: true },
      })
    ).map((r) => r.link)
  )
  for (let start = 0; start < rows.length; start += LIST_PAGE_SIZE) {
    const keys = pageLinks(rows.slice(start, start + LIST_PAGE_SIZE).map((r) => r.display)).map(
      (l) => l.key
    )
    if (keys.some((k) => !inChat.has(k))) return start / LIST_PAGE_SIZE
  }
  return -1
}

/** The page's links keyed exactly as the cleaner would key them if pasted. */
const pageLinks = (displays: string[]): ExtractedLink[] => {
  const seen = new Set<string>()
  const out: ExtractedLink[] = []
  for (const d of displays) {
    const link = normalizeUrl(d, { onlyJoinLinks: env.ONLY_JOIN_LINKS })
    if (!link || seen.has(link.key)) continue
    seen.add(link.key)
    out.push(link)
  }
  return out
}

/**
 * The links shown on a /list message — what copying the message would give — limited to
 * collected links (so a group title that happens to contain a URL isn't picked up).
 */
const linksOnMessage = async (message: { text?: string; entities?: readonly unknown[] }) => {
  const entities = ((message.entities ?? []) as { type: string }[]).filter((e) => e.type === 'url')
  const found = extractLinks(
    { text: message.text, entities: entities as never },
    { onlyJoinLinks: env.ONLY_JOIN_LINKS }
  )
  if (!found.length) return []
  const collected = await prisma.collectedLink.findMany({
    where: { status: 'verified' },
    select: { display: true },
  })
  const known = new Set(pageLinks(collected.map((c) => c.display)).map((l) => l.key))
  return found.filter((l) => known.has(l.key))
}

/** Fallback when the message text can't be read: the page's displays from the DB. */
const pageDisplays = async (page: number) => {
  const where = { status: 'verified' }
  const p = clampPage(page, await prisma.collectedLink.count({ where }))
  const rows = await prisma.collectedLink.findMany({
    where,
    orderBy: [{ firstSeenAt: 'desc' }, { id: 'desc' }],
    skip: p * LIST_PAGE_SIZE,
    take: LIST_PAGE_SIZE,
    select: { display: true },
  })
  return rows.map((r) => r.display)
}

const processing = new Set<number>()

/** "Go to page": the prompt waiting for the owner's number, and the /list message it moves. */
let pendingJump: { promptId: number; listId: number } | null = null

/** The owner's reply to "which page?" — a bare number. Handled here; nothing else sees it. */
export const jumpReplyListener: MessageListener = async (ctx) => {
  if (!pendingJump || ctx.chat.type !== 'private' || !isOwner(ctx.from?.id)) return
  const text = (getContent(ctx.message).text ?? '').trim()
  const reply = (ctx.message as { reply_to_message?: { message_id: number } }).reply_to_message
  if (!/^\d{1,6}$/.test(text) && reply?.message_id !== pendingJump.promptId) return
  const { promptId, listId } = pendingJump
  requestDelete(ctx.telegram, ctx.chat.id, ctx.message.message_id)
  const n = Number(text)
  if (!/^\d{1,6}$/.test(text) || n < 1) return true // not a number: keep waiting (the prompt stays)
  pendingJump = null
  requestDelete(ctx.telegram, ctx.chat.id, promptId)
  const { text: body, reply_markup } = await loadPage(n - 1) // past the end → the last page
  await ctx.telegram
    .editMessageText(ctx.chat.id, listId, undefined, body, { ...MESSAGE_OPTS, reply_markup })
    .catch((err) => {
      if (!isNotModified(err)) console.error('[list] jump failed:', err)
    })
  return true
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

  bot.action(LIST_CB.processRe, (ctx) => {
    if (!isOwner(ctx.from?.id)) return
    const message = ctx.callbackQuery.message
    if (!message || processing.has(message.message_id)) {
      fireAndForget(ctx.answerCbQuery('Already processing…'), 'list')
      return
    }
    fireAndForget(ctx.answerCbQuery('Processing this page…'), 'list')
    const page = Number(ctx.match[1])
    processing.add(message.message_id)
    fireAndForget(
      (async () => {
        try {
          const shown = await linksOnMessage(message as { text?: string; entities?: unknown[] })
          const links = shown.length ? shown : pageLinks((await pageDisplays(page)).filter(Boolean))
          await processBatch(ctx.telegram, env.OWNER_USER_ID, [
            {
              messageId: null,
              links,
              username: ctx.from?.username ?? null,
              userId: ctx.from?.id ?? null,
            },
          ])
          const { text, reply_markup } = await loadPage(page)
          await ctx.telegram
            .editMessageText(message.chat.id, message.message_id, undefined, text, {
              ...MESSAGE_OPTS,
              reply_markup,
            })
            .catch((err) => {
              if (!isNotModified(err)) throw err
            })
        } finally {
          processing.delete(message.message_id)
        }
      })(),
      'list'
    )
  })

  bot.action(LIST_CB.jump, (ctx) => {
    if (!isOwner(ctx.from?.id)) return
    fireAndForget(ctx.answerCbQuery(), 'list')
    const message = ctx.callbackQuery.message
    if (!message) return
    fireAndForget(
      (async () => {
        const total = await prisma.collectedLink.count({ where: { status: 'verified' } })
        if (pendingJump) requestDelete(ctx.telegram, message.chat.id, pendingJump.promptId)
        const prompt = await ctx.telegram.sendMessage(
          message.chat.id,
          `🔢 Which page? Send a number from 1 to ${totalPages(total)}.`,
          { reply_markup: { force_reply: true, input_field_placeholder: 'Page number' } }
        )
        pendingJump = { promptId: prompt.message_id, listId: message.message_id }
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
