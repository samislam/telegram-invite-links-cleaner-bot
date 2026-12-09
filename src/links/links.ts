/**
 * Link extraction + normalization. Pure functions (no I/O) — covered by links.spec.ts.
 *
 * Extraction uses the entities Telegram already parsed (`url` + hidden `text_link`) instead of a
 * hand-written regex, so trailing punctuation, e-mails, `file.txt`, long TLDs, and links hidden
 * behind words are all handled the way the Telegram app itself shows them.
 */
import type { MessageEntity } from 'telegraf/types'

export interface ExtractedLink {
  /** Dedup key (stored in the DB). */
  key: string
  /** What the bot posts back. */
  display: string
}

export type TelegramLinkKind = 'invite' | 'addlist' | 'username' | 'post' | 'other'

export interface TelegramLink {
  kind: TelegramLinkKind
  key: string
  display: string
  /** For `post`: the channel link, used when only join links are wanted. */
  channel?: { key: string; display: string }
}

const TELEGRAM_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog'])

/** First path segments that are Telegram features, not usernames. */
const RESERVED_PATHS = new Set([
  'c',
  's',
  'share',
  'proxy',
  'socks',
  'iv',
  'setlanguage',
  'addstickers',
  'addemoji',
  'addtheme',
  'boost',
  'bg',
  'login',
  'confirmphone',
  'invoice',
  'giftcode',
  'm',
  'contact',
  'nft',
  'joinchat',
  'addlist',
])

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/
const INVITE_HASH_RE = /^[A-Za-z0-9_-]{8,}$/
const SLUG_RE = /^[A-Za-z0-9_-]+$/

const TRAILING_JUNK_RE = /[\s"'”’»)\].,;:!?]+$/

/** URLs from a message's text/caption via its entities, in order. */
export const extractUrlsFromEntities = (
  text: string | undefined,
  entities: readonly MessageEntity[] | undefined
): string[] => {
  if (!entities?.length) return []
  const urls: string[] = []
  for (const entity of entities) {
    if (entity.type === 'url' && text) {
      // entity offsets are UTF-16 code units — the same units JS strings use
      urls.push(text.slice(entity.offset, entity.offset + entity.length))
    } else if (entity.type === 'text_link') {
      urls.push(entity.url)
    }
  }
  return urls
}

const tgDisplay = (path: string) => `https://t.me/${path}`

const telegramLink = (kind: TelegramLinkKind, path: string, keyPath = path): TelegramLink => ({
  kind,
  key: `t.me/${keyPath}`,
  display: tgDisplay(path),
})

/** Parse `tg://` deep links into their t.me equivalents. */
const parseTgScheme = (url: URL): TelegramLink | null => {
  const action = url.hostname.toLowerCase()
  const q = url.searchParams
  if (action === 'join') {
    const hash = q.get('invite')
    return hash && INVITE_HASH_RE.test(hash) ? telegramLink('invite', `+${hash}`) : null
  }
  if (action === 'addlist') {
    const slug = q.get('slug')
    return slug && SLUG_RE.test(slug) ? telegramLink('addlist', `addlist/${slug}`) : null
  }
  if (action === 'resolve') {
    const domain = q.get('domain')
    if (!domain || !USERNAME_RE.test(domain)) return null
    const post = q.get('post')
    const channel = telegramLink('username', domain, domain.toLowerCase())
    if (post && /^\d+$/.test(post)) {
      return {
        ...telegramLink('post', `${domain}/${post}`, `${domain.toLowerCase()}/${post}`),
        channel,
      }
    }
    return channel
  }
  return null
}

/** Classify a t.me / telegram.me / username.t.me URL. Returns null for non-Telegram hosts. */
export const parseTelegramUrl = (url: URL): TelegramLink | null => {
  if (url.protocol === 'tg:') return parseTgScheme(url)

  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  let segments = url.pathname.split('/').filter(Boolean)

  // username.t.me form
  if (!TELEGRAM_HOSTS.has(host)) {
    const sub = host.match(/^([a-z0-9_]+)\.(?:t\.me|telegram\.me)$/)
    if (!sub) return null
    segments = [sub[1], ...segments]
  }

  const [first, second, third] = segments
  if (!first) return null

  if (first.startsWith('+')) {
    const hash = first.slice(1)
    if (INVITE_HASH_RE.test(hash)) return telegramLink('invite', `+${hash}`)
  }
  if (first.toLowerCase() === 'joinchat' && second && INVITE_HASH_RE.test(second)) {
    // old-style invite → same invite as t.me/+HASH
    return telegramLink('invite', `+${second}`)
  }
  if (first.toLowerCase() === 'addlist' && second && SLUG_RE.test(second)) {
    return telegramLink('addlist', `addlist/${second}`)
  }
  if (!RESERVED_PATHS.has(first.toLowerCase()) && USERNAME_RE.test(first)) {
    // usernames are case-insensitive → lower-case key, keep original case for display
    const channel = telegramLink('username', first, first.toLowerCase())
    if (second && /^\d+$/.test(second)) {
      const tail = third && /^\d+$/.test(third) ? `/${third}` : ''
      return {
        ...telegramLink(
          'post',
          `${first}/${second}${tail}`,
          `${first.toLowerCase()}/${second}${tail}`
        ),
        channel,
      }
    }
    if (!second) {
      // a bot link with parameters (t.me/SomeBot?start=abc) is its own link: ?start=abc and ?start=xyz differ
      if (url.search) {
        return {
          kind: 'username',
          key: `t.me/${first.toLowerCase()}${url.search}`,
          display: tgDisplay(`${first}${url.search}`),
        }
      }
      return channel
    }
  }

  const path = segments.join('/')
  return {
    kind: 'other',
    key: `t.me/${path}${url.search}`,
    display: tgDisplay(`${path}${url.search}`),
  }
}

/** Turn a raw URL string into a stable key + display form; null if it isn't a usable link. */
export const normalizeUrl = (
  raw: string,
  { onlyJoinLinks }: { onlyJoinLinks: boolean }
): ExtractedLink | null => {
  const trimmed = raw.trim().replace(TRAILING_JUNK_RE, '')
  if (!trimmed) return null

  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }

  const tg =
    url.protocol === 'tg:' || url.protocol === 'http:' || url.protocol === 'https:'
      ? parseTelegramUrl(url)
      : null

  if (onlyJoinLinks) {
    if (!tg) return null
    if (tg.kind === 'invite' || tg.kind === 'addlist' || tg.kind === 'username') {
      return { key: tg.key, display: tg.display }
    }
    if (tg.kind === 'post' && tg.channel) return tg.channel
    return null
  }

  if (tg) return { key: tg.key, display: tg.display }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null

  const host = url.hostname.replace(/^www\./, '')
  if (!host.includes('.')) return null
  const path = url.pathname.replace(/\/+$/, '')
  return { key: `${host}${path}${url.search}`, display: trimmed }
}

/** All distinct links in a message (text or caption), in order of appearance. */
export const extractLinks = (
  message: {
    text?: string
    entities?: readonly MessageEntity[]
    caption?: string
    caption_entities?: readonly MessageEntity[]
  },
  opts: { onlyJoinLinks: boolean }
): ExtractedLink[] => {
  const raw = [
    ...extractUrlsFromEntities(message.text, message.entities),
    ...extractUrlsFromEntities(message.caption, message.caption_entities),
  ]
  const seen = new Set<string>()
  const links: ExtractedLink[] = []
  for (const r of raw) {
    const link = normalizeUrl(r, opts)
    if (!link || seen.has(link.key)) continue
    seen.add(link.key)
    links.push(link)
  }
  return links
}

const PLAIN_TG_URL_RE =
  /(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/[^\s<>"'()]+/gi

/** Links in plain text with no entities (e.g. a .txt file), keyed exactly like extractLinks. */
export const extractLinksFromPlainText = (
  text: string,
  opts: { onlyJoinLinks: boolean }
): ExtractedLink[] => {
  const seen = new Set<string>()
  const links: ExtractedLink[] = []
  for (const m of text.matchAll(PLAIN_TG_URL_RE)) {
    const link = normalizeUrl(m[0], opts)
    if (!link || seen.has(link.key)) continue
    seen.add(link.key)
    links.push(link)
  }
  return links
}

// ---------------------------------------------------------------------------------------------
// Chat links (groups/channels) — what the owner's /list collects
// ---------------------------------------------------------------------------------------------

/**
 * - `invite`  t.me/+HASH, t.me/joinchat/HASH — always a group or channel
 * - `addlist` t.me/addlist/SLUG — a shared folder of groups/channels
 * - `public`  t.me/name — could be a channel/group OR a person/bot; must be verified
 */
export type ChatLinkKind = 'invite' | 'addlist' | 'public'

export interface ChatLink extends ExtractedLink {
  kind: ChatLinkKind
  /** For `public`: the username as written (original case). */
  username?: string
}

/** Classify one raw URL as a group/channel link candidate; null for anything else. */
export const toChatLink = (raw: string): ChatLink | null => {
  const trimmed = raw.trim().replace(TRAILING_JUNK_RE, '')
  if (!trimmed) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }
  if (!['tg:', 'http:', 'https:'].includes(url.protocol)) return null

  const tg = parseTelegramUrl(url)
  if (!tg) return null
  if (tg.kind === 'invite' || tg.kind === 'addlist') {
    return { key: tg.key, display: tg.display, kind: tg.kind }
  }
  const channel = tg.kind === 'username' ? tg : tg.kind === 'post' ? tg.channel : undefined
  if (!channel) return null
  return {
    key: channel.key,
    display: channel.display,
    kind: 'public',
    username: channel.display.slice('https://t.me/'.length).split('?')[0],
  }
}

/** All distinct group/channel link candidates in a message, in order of appearance. */
export const extractChatLinks = (message: Parameters<typeof extractLinks>[0]): ChatLink[] => {
  const raw = [
    ...extractUrlsFromEntities(message.text, message.entities),
    ...extractUrlsFromEntities(message.caption, message.caption_entities),
  ]
  const seen = new Set<string>()
  const links: ChatLink[] = []
  for (const r of raw) {
    const link = toChatLink(r)
    if (!link || seen.has(link.key)) continue
    seen.add(link.key)
    links.push(link)
  }
  return links
}
