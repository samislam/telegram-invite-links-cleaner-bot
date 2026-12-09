/** Integration tests against a real SQLite database (see test/setup.ts). */
import { beforeEach, describe, expect, test } from 'bun:test'
import type { Telegram } from 'telegraf'
import type { User } from 'telegraf/types'
import { prisma } from '../src/db/prisma'
import { dbLimiterStore } from '../src/db/limiter-store'
import { TelegramError } from 'telegraf'
import { getState, listStates, setState } from '../src/db/bot-state'
import { recordLink } from '../src/collector/collect-links.listener'
import { claimLinks, processBatch, type BatchItem } from '../src/listeners/decouple.listener'
import { loadPage } from '../src/owner/list.command'
import { toChatLink } from '../src/links/links'

beforeEach(async () => {
  await prisma.collectedLinkSender.deleteMany()
  await prisma.collectedLink.deleteMany()
  await prisma.processedLink.deleteMany()
  await prisma.botState.deleteMany()
  await prisma.expiredLink.deleteMany()
})

const user = (id: number, extra: Partial<User> = {}): User => ({
  id,
  is_bot: false,
  first_name: `User${id}`,
  ...extra,
})

const item = (messageId: number, keys: string[]): BatchItem => ({
  messageId,
  links: keys.map((k) => ({ key: k, display: `https://${k}` })),
  username: 'u',
  userId: 5,
})

/** Fake Telegram client that records calls in order; sendMessage returns increasing ids. */
const fakeTelegram = () => {
  const calls: { method: string; text?: string }[] = []
  let nextId = 1000
  const tg = {
    sendMessage: async (_chatId: number, text: string) => {
      calls.push({ method: 'sendMessage', text })
      return { message_id: nextId++ }
    },
    editMessageText: async (_c: number, _m: number, _i: undefined, text: string) => {
      calls.push({ method: 'editMessageText', text })
      return true
    },
  }
  return { tg: tg as unknown as Telegram, calls }
}

describe('bot state + flood store', () => {
  test('state round-trip and prefix listing', async () => {
    await setState('a:1', { x: 1 })
    await setState('a:2', { x: 2 })
    await setState('b:1', 'other')
    expect(await getState('a:1')).toEqual({ x: 1 })
    expect((await listStates('a:')).map((s) => s.key).sort()).toEqual(['a:1', 'a:2'])
  })

  test('limiter state is persisted; the flood pause is never shortened', async () => {
    expect(await dbLimiterStore.load()).toBeNull()
    await dbLimiterStore.save({
      floodUntil: 5000,
      penalty: 2,
      penaltyAt: 1,
      blocked: { 'chat:7': 9 },
    })
    await dbLimiterStore.save({ floodUntil: 3000, penalty: 2, penaltyAt: 1, blocked: {} })
    const state = await dbLimiterStore.load()
    expect(state?.floodUntil).toBe(5000)
    expect(state?.blocked).toEqual({})
  })

  test('a flood pause saved by the previous version is still honoured', async () => {
    await setState('telegram-flood-until', 123_456)
    expect((await dbLimiterStore.load())?.floodUntil).toBe(123_456)
  })
})

describe('cleaner outbox', () => {
  test('claims dedupe within a batch and against earlier batches; chat ids > 32 bits work', async () => {
    const chat = -1001234567890
    const first = await claimLinks(chat, [item(1, ['a.com', 'b.com']), item(2, ['a.com'])])
    expect(first.map((c) => c.display)).toEqual(['https://a.com', 'https://b.com'])
    const second = await claimLinks(chat, [item(3, ['b.com', 'c.com'])])
    expect(second.map((c) => c.display)).toEqual(['https://c.com'])
    // other chats have their own base
    expect(await claimLinks(42, [item(4, ['a.com'])])).toHaveLength(1)
  })

  test('full batch: processing → found → links one by one → result; rows marked sent', async () => {
    const chat = 77
    await claimLinks(chat, [item(1, ['old.com'])]) // already known → duplicate
    await prisma.processedLink.updateMany({ data: { messageId: 1 } })

    const { tg, calls } = fakeTelegram()
    await processBatch(tg, chat, [item(10, ['old.com', 'n1.com']), item(11, ['n2.com', 'n1.com'])])

    expect(calls.map((c) => c.text)).toEqual([
      '⏳ Processing...',
      'Found 4 links\n2 duplicates\n2 new\n\nSending now the cleaned links...',
      'https://n1.com',
      'https://n2.com',
      '✅ Successfully processed 4 links\n2 duplicates\n2 new',
    ])
    expect(
      await prisma.processedLink.count({ where: { chatId: BigInt(chat), messageId: null } })
    ).toBe(0)
  })

  test('batch without links sends nothing', async () => {
    const { tg, calls } = fakeTelegram()
    await processBatch(tg, 78, [item(1, []), item(2, [])])
    expect(calls).toHaveLength(0)
  })

  test('a link that fails transiently stays in the outbox for the next start', async () => {
    const { tg } = fakeTelegram()
    let n = 0
    ;(tg as any).sendMessage = async (_c: number, text: string) => {
      if (text === 'https://fail.com')
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      return { message_id: ++n }
    }
    await processBatch(tg, 79, [item(1, ['ok.com', 'fail.com'])])
    const pending = await prisma.processedLink.findMany({ where: { messageId: null } })
    expect(pending.map((p) => p.link)).toEqual(['fail.com'])
  })
})

describe('chat that blocks the bot mid-batch', () => {
  test('stops at the first 403: no further calls, remaining links stay in the outbox', async () => {
    const texts: string[] = []
    let n = 0
    const tg = {
      sendMessage: async (_c: number, text: string) => {
        texts.push(text)
        if (text === 'https://l2.com') {
          throw new TelegramError({
            error_code: 403,
            description: 'Forbidden: bot was blocked by the user',
          })
        }
        return { message_id: ++n }
      },
      editMessageText: async () => true,
    } as unknown as Telegram
    await processBatch(tg, 80, [item(1, ['l1.com', 'l2.com', 'l3.com', 'l4.com'])])
    // status, l1, l2 (403) — then nothing: no l3/l4, no result message
    expect(texts).toEqual(['⏳ Processing...', 'https://l1.com', 'https://l2.com'])
    const pending = await prisma.processedLink.findMany({ where: { chatId: 80n, messageId: null } })
    expect(pending.map((p) => p.link).sort()).toEqual(['l2.com', 'l3.com', 'l4.com'])
  })
})

describe('collector + /list', () => {
  test('first send creates, repeats count distinct senders', async () => {
    const link = toChatLink('https://t.me/+AbC-dEf12345')!
    expect(await recordLink(link, user(1, { username: 'one' }))).toBe(true)
    expect(await recordLink(link, user(2))).toBe(false)
    expect(await recordLink(link, user(2))).toBe(false)
    const row = await prisma.collectedLink.findUniqueOrThrow({
      where: { key: link.key },
      include: { _count: { select: { senders: true } } },
    })
    expect(row.sendCount).toBe(3)
    expect(row._count.senders).toBe(2)
    expect(row.status).toBe('verified')
    expect(row.firstSenderUsername).toBe('one')
  })

  test('public t.me/name links are listed at once (no username lookups)', async () => {
    await recordLink(toChatLink('https://t.me/SomeChan')!, user(1))
    await recordLink(
      toChatLink('https://t.me/+Invite12345')!,
      user(3, { first_name: 'Sara', username: 'sara' })
    )
    const page = await loadPage(0)
    expect(page.text).toContain('2 total')
    expect(page.text).toContain('t.me/+Invite12345')
    expect(page.text).toContain('SomeChan')
    expect(page.text).toContain('@sara')
  })

  test('links left pending / rejected by the old lookups get listed on start', async () => {
    const { listAllPublicLinks } = await import('../src/collector/list-public-links')
    await recordLink(toChatLink('https://t.me/OldOne')!, user(1))
    await prisma.collectedLink.updateMany({ data: { status: 'pending' } })
    expect((await loadPage(0)).text).not.toContain('OldOne')
    await listAllPublicLinks()
    expect((await loadPage(0)).text).toContain('OldOne')
  })
})

describe('marking known expired links: deleted messages, blocked users', () => {
  const tgErr = (code: number, description: string) =>
    new TelegramError({ ok: false, error_code: code, description } as never)

  test('a deleted bot message is skipped, remembered, and not mentioned; a blocked chat stops with no notification', async () => {
    const { markEverywhere, MESSAGE_GONE } = await import('../src/expired/expired-marker')
    const key = 't.me/+deadDEADdead1'
    // chat 1: two bot messages, the user deleted #11 · chat 2: the user blocked the bot · chat 3: everything deleted
    for (const [chatId, messageId] of [
      [1, 10],
      [1, 11],
      [2, 20],
      [2, 21],
      [3, 30],
    ]) {
      await prisma.processedLink.create({
        data: { chatId: BigInt(chatId), link: `${key}-${messageId}`, display: 'x', messageId },
      })
    }
    const keys = [10, 11, 20, 21, 30].map((m) => `${key}-${m}`)
    const reacted: string[] = []
    const sent: number[] = []
    const tg = {
      setMessageReaction: async (chatId: number, messageId: number) => {
        reacted.push(`${chatId}/${messageId}`)
        if (messageId === 11 || messageId === 30)
          throw tgErr(400, 'Bad Request: message to react not found')
        if (chatId === 2) throw tgErr(403, 'Forbidden: bot was blocked by the user')
        return true
      },
      sendMessage: async (chatId: number) => {
        sent.push(chatId)
        return { message_id: 900 + chatId }
      },
      editMessageText: async () => true,
      deleteMessages: async () => true,
    } as unknown as Telegram

    await markEverywhere(tg, keys, true, true)
    expect(reacted).toEqual(['1/10', '1/11', '2/20', '3/30']) // chat 2 stopped after the first refusal
    expect(sent).toEqual([1]) // only chat 1 hears about it (1 marked); blocked + all-deleted chats: nothing
    expect(await getState<{ count: number }>('expired-notif:1')).toMatchObject({ count: 1 })
    const gone = await prisma.processedLink.findMany({ where: { messageId: MESSAGE_GONE } })
    expect(gone.map((g) => g.link).sort()).toEqual([`${key}-11`, `${key}-30`])

    // a later report never touches the deleted ones again
    reacted.length = 0
    await markEverywhere(tg, keys, true, false)
    expect(reacted).not.toContain('1/11')
    expect(reacted).not.toContain('3/30')
  })
})

describe('expired notification: one at a time, running total, reset on answer', () => {
  test('a second report replaces the unanswered notification with the sum; OK resets the count', async () => {
    const { markEverywhere, dismissExpiredNotification } =
      await import('../src/expired/expired-marker')
    for (const [m, link] of [
      [10, 'a'],
      [11, 'b'],
      [12, 'c'],
    ] as const) {
      await prisma.processedLink.create({
        data: { chatId: 7n, link: `t.me/+${link}xxxxxxxxx`, display: 'x', messageId: m },
      })
    }
    const sent: string[] = []
    let next = 500
    const tg = {
      setMessageReaction: async () => true,
      sendMessage: async (_c: number, text: string) => {
        sent.push(text)
        return { message_id: next++ }
      },
      deleteMessages: async () => true,
    } as unknown as Telegram
    await markEverywhere(tg, ['t.me/+axxxxxxxxx'], true, true)
    await markEverywhere(tg, ['t.me/+bxxxxxxxxx', 't.me/+cxxxxxxxxx'], true, true)
    expect(sent[0]).toContain('Found 1 ')
    expect(sent[1]).toContain('Found 3 ') // 1 + 2, the first one replaced
    expect(await getState<{ count: number; messageId: number }>('expired-notif:7')).toMatchObject({
      count: 3,
      messageId: 501,
    })
    await dismissExpiredNotification(tg, 7, 501)
    expect(await getState('expired-notif:7')).toBeNull()
  })
})

describe('known expired links are not sent at all', () => {
  test('a batch drops expired links (not claimed, not posted), counts them in the result', async () => {
    await prisma.expiredLink.create({ data: { key: 't.me/+deadDEAD1234', display: 'x' } })
    const sent: string[] = []
    let next = 100
    const tg = {
      sendMessage: async (_c: number, text: string) => {
        sent.push(text)
        return { message_id: next++ }
      },
      editMessageText: async () => true,
      deleteMessages: async () => true,
      setMessageReaction: async () => true,
    } as unknown as Telegram
    await processBatch(tg, 42, [item(1, ['t.me/+deadDEAD1234', 't.me/+liveLIVE1234'])])
    expect(sent).toContain('https://t.me/+liveLIVE1234')
    expect(sent).not.toContain('https://t.me/+deadDEAD1234')
    expect(await prisma.processedLink.count({ where: { link: 't.me/+deadDEAD1234' } })).toBe(0)
    expect(sent.some((t) => t.includes('1 known expired — not sent'))).toBe(true)
  })
})
