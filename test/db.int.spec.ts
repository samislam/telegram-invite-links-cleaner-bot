/** Integration tests against a real SQLite database (see test/setup.ts). */
import { beforeEach, describe, expect, test } from 'bun:test'
import type { Telegram } from 'telegraf'
import type { User } from 'telegraf/types'
import { prisma } from '../src/db/prisma'
import { dbFloodStore } from '../src/db/flood-store'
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

  test('flood pause is persisted and never shortened', async () => {
    expect(await dbFloodStore.load()).toBe(0)
    await dbFloodStore.save(5000)
    await dbFloodStore.save(3000) // shorter → ignored
    expect(await dbFloodStore.load()).toBe(5000)
    await dbFloodStore.save(9000)
    expect(await dbFloodStore.load()).toBe(9000)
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

  test('public t.me/name starts pending and is hidden from /list until verified', async () => {
    await recordLink(toChatLink('https://t.me/SomeChan')!, user(1))
    await recordLink(
      toChatLink('https://t.me/+Invite12345')!,
      user(3, { first_name: 'Sara', username: 'sara' })
    )
    const page = await loadPage(0)
    expect(page.text).toContain('1 total')
    expect(page.text).toContain('t.me/+Invite12345')
    expect(page.text).not.toContain('SomeChan')
    expect(page.text).toContain('@sara')
  })
})
