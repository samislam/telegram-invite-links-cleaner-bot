/** Renders one /list page (pure — covered by list-render.spec.ts). */
import type { InlineKeyboardMarkup } from 'telegraf/types'
import type { ChatLinkKind } from '../links/links'

export const LIST_PAGE_SIZE = 10

export const LIST_CB = {
  page: (n: number) => `list:p:${n}`,
  pageRe: /^list:p:(\d+)$/,
  process: (n: number) => `list:proc:${n}`,
  processRe: /^list:proc:(\d+)$/,
  jump: 'list:jump',
  close: 'list:close',
  noop: 'list:noop',
} as const

export interface ListSender {
  id: number | bigint
  firstName?: string | null
  lastName?: string | null
  username?: string | null
  isPremium?: boolean | null
}

export interface ListItem {
  display: string
  kind: ChatLinkKind
  chatTitle?: string | null
  chatType?: string | null
  firstSender: ListSender | null
  /** Distinct people who sent it. */
  senderCount: number
  firstSeenAt: Date
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const KIND_LABEL: Record<ListItem['kind'], string> = {
  invite: 'private invite',
  addlist: 'folder',
  public: 'public',
}

export const totalPages = (total: number) => Math.max(1, Math.ceil(total / LIST_PAGE_SIZE))

export const clampPage = (page: number, total: number) =>
  Math.min(Math.max(0, Math.floor(page) || 0), totalPages(total) - 1)

/** "26 Nov 2026, 14:32" in the given timezone. */
const formatDate = (date: Date, timeZone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(date))
      .map((p) => [p.type, p.value])
  )
  return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute}`
}

/**
 * User-controlled fields are capped so 10 worst-case entries stay under Telegram's
 * 4096-character message limit (a longer message would be rejected).
 */
const MAX_TITLE = 48
const MAX_NAME = 40
const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

const renderSender = (item: ListItem) => {
  const s = item.firstSender
  if (!s) return '👤 <i>unknown sender</i>'
  const name = truncate([s.firstName, s.lastName].filter(Boolean).join(' ') || 'no name', MAX_NAME)
  const parts = [`<a href="tg://user?id=${s.id}">${escapeHtml(name)}</a>`]
  if (s.username) parts.push(`@${escapeHtml(s.username)}`)
  parts.push(`id <code>${s.id}</code>`)
  if (s.isPremium) parts.push('⭐')
  return `👤 ${parts.join(' · ')}`
}

const renderItem = (item: ListItem, n: number, timeZone: string) => {
  const lines = [`<b>${n}.</b> ${escapeHtml(item.display)}`]
  const what = item.chatTitle
    ? `📢 <b>${escapeHtml(truncate(item.chatTitle, MAX_TITLE))}</b> · ${escapeHtml(item.chatType ?? KIND_LABEL[item.kind])}`
    : `📢 ${KIND_LABEL[item.kind]}`
  lines.push(what)
  lines.push(renderSender(item))
  const by = item.senderCount > 1 ? ` · sent by ${item.senderCount} people` : ''
  lines.push(`🕒 ${formatDate(item.firstSeenAt, timeZone)}${by}`)
  return lines.join('\n')
}

export const renderListPage = (args: {
  items: ListItem[]
  page: number
  total: number
  timeZone: string
  /** Every link on this page is already in the owner's chat → ✅, no Process button. */
  processed?: boolean
  /** The first page still to process (-1 / undefined: none) — a button jumps there. */
  firstOpen?: number
}): { text: string; reply_markup: InlineKeyboardMarkup } => {
  const { items, total, timeZone } = args
  const pages = totalPages(total)
  const page = clampPage(args.page, total)

  const done = !!args.processed && items.length > 0
  const header = `📥 <b>Collected links</b> · page ${page + 1}/${pages} · ${total} total${done ? ' · ✅ processed' : ''}`
  const body = items.length
    ? items.map((it, i) => renderItem(it, page * LIST_PAGE_SIZE + i + 1, timeZone)).join('\n\n')
    : '<i>No links collected yet.</i>'

  const nav = []
  if (page > 1) nav.push({ text: '⏮ 1', callback_data: LIST_CB.page(0) })
  if (page > 0) nav.push({ text: '◀️', callback_data: LIST_CB.page(page - 1) })
  // the page counter: tap it to type a page number (only worth it with more than one page)
  nav.push({
    text: pages > 1 ? `${page + 1}/${pages} 🔢` : `${page + 1}/${pages}`,
    callback_data: pages > 1 ? LIST_CB.jump : LIST_CB.noop,
  })
  if (page < pages - 1) nav.push({ text: '▶️', callback_data: LIST_CB.page(page + 1) })
  if (page < pages - 2) nav.push({ text: `${pages} ⏭`, callback_data: LIST_CB.page(pages - 1) })

  return {
    text: `${header}\n\n${body}`,
    reply_markup: {
      inline_keyboard: [
        nav,
        ...(items.length && !done
          ? [[{ text: '📤 Process this page', callback_data: LIST_CB.process(page) }]]
          : []),
        ...(args.firstOpen !== undefined && args.firstOpen >= 0 && args.firstOpen !== page
          ? [
              [
                {
                  text: `⏩ Next to process: page ${args.firstOpen + 1}`,
                  callback_data: LIST_CB.page(args.firstOpen),
                },
              ],
            ]
          : []),
        [
          { text: '🔄 Refresh', callback_data: LIST_CB.page(page) },
          { text: '✖️ Close', callback_data: LIST_CB.close },
        ],
      ],
    },
  }
}
