import { describe, expect, test } from 'bun:test'
import { LIST_CB, clampPage, renderListPage, type ListItem } from './list-render'

const item = (over: Partial<ListItem> = {}): ListItem => ({
  display: 'https://t.me/+AbC-dEf12345',
  kind: 'invite',
  firstSender: { id: 42, firstName: 'Ahmad', lastName: 'Ali', username: 'ahmad' },
  senderCount: 1,
  firstSeenAt: new Date('2026-11-26T14:32:00Z'),
  ...over,
})

const buttons = (r: ReturnType<typeof renderListPage>) =>
  r.reply_markup.inline_keyboard.flat().map((b) => ('callback_data' in b ? b.callback_data : ''))

describe('renderListPage', () => {
  test('shows link, sender name, username, id and date', () => {
    const { text } = renderListPage({ items: [item()], page: 0, total: 1, timeZone: 'UTC' })
    expect(text).toContain('https://t.me/+AbC-dEf12345')
    expect(text).toContain('<a href="tg://user?id=42">Ahmad Ali</a>')
    expect(text).toContain('@ahmad')
    expect(text).toContain('<code>42</code>')
    expect(text).toContain('26 Nov 2026, 14:32')
    expect(text).toContain('page 1/1 · 1 total')
  })

  test('escapes HTML in user-controlled names and titles', () => {
    const { text } = renderListPage({
      items: [item({ chatTitle: '<b>x</b>', firstSender: { id: 1, firstName: 'A & <i>' } })],
      page: 0,
      total: 1,
      timeZone: 'UTC',
    })
    expect(text).toContain('&lt;b&gt;x&lt;/b&gt;')
    expect(text).toContain('A &amp; &lt;i&gt;')
  })

  test('respects the timezone', () => {
    const { text } = renderListPage({
      items: [item()],
      page: 0,
      total: 1,
      timeZone: 'Asia/Damascus',
    })
    expect(text).toContain('17:32')
  })

  test('shows sender count only when more than one person sent it', () => {
    const one = renderListPage({ items: [item()], page: 0, total: 1, timeZone: 'UTC' }).text
    const many = renderListPage({
      items: [item({ senderCount: 3 })],
      page: 0,
      total: 1,
      timeZone: 'UTC',
    }).text
    expect(one).not.toContain('sent by')
    expect(many).toContain('sent by 3 people')
  })

  test('unknown sender (migrated links)', () => {
    const { text } = renderListPage({
      items: [item({ firstSender: null })],
      page: 0,
      total: 1,
      timeZone: 'UTC',
    })
    expect(text).toContain('unknown sender')
  })

  test('pagination buttons: first / prev / jump / next / last', () => {
    const opts = { items: [item()], total: 25, timeZone: 'UTC', processed: true }
    expect(buttons(renderListPage({ ...opts, page: 0 }))).toEqual([
      LIST_CB.jump,
      LIST_CB.page(1),
      LIST_CB.page(2),
      LIST_CB.page(0),
      LIST_CB.close,
    ])
    expect(buttons(renderListPage({ ...opts, page: 1 }))).toEqual([
      LIST_CB.page(0),
      LIST_CB.jump,
      LIST_CB.page(2),
      LIST_CB.page(1),
      LIST_CB.close,
    ])
    expect(buttons(renderListPage({ ...opts, page: 2 }))).toEqual([
      LIST_CB.page(0),
      LIST_CB.page(1),
      LIST_CB.jump,
      LIST_CB.page(2),
      LIST_CB.close,
    ])
  })

  test('a single page: no jump', () => {
    const r = renderListPage({
      items: [item()],
      page: 0,
      total: 3,
      timeZone: 'UTC',
      processed: true,
    })
    expect(buttons(r)).toEqual([LIST_CB.noop, LIST_CB.page(0), LIST_CB.close])
  })

  test('numbering continues across pages; empty state', () => {
    expect(renderListPage({ items: [item()], page: 1, total: 11, timeZone: 'UTC' }).text).toContain(
      '<b>11.</b>'
    )
    expect(renderListPage({ items: [], page: 0, total: 0, timeZone: 'UTC' }).text).toContain(
      'No links collected yet'
    )
  })

  test('message stays under Telegram 4096-char limit with 10 long entries', () => {
    const long = item({
      display: 'https://t.me/+' + 'A'.repeat(40),
      chatTitle: 'T'.repeat(128),
      firstSender: {
        id: 1234567890,
        firstName: 'F'.repeat(64),
        lastName: 'L'.repeat(64),
        username: 'u'.repeat(32),
      },
      senderCount: 2,
    })
    const { text } = renderListPage({
      items: Array(10).fill(long),
      page: 0,
      total: 10,
      timeZone: 'UTC',
    })
    expect(text.replace(/<[^>]+>/g, '').length).toBeLessThan(4096)
  })

  test('clampPage', () => {
    expect(clampPage(99, 25)).toBe(2)
    expect(clampPage(-1, 25)).toBe(0)
    expect(clampPage(0, 0)).toBe(0)
  })

  test('Process button until the page is processed, then ✅ and no button', () => {
    const open = renderListPage({ items: [item()], page: 2, total: 30, timeZone: 'UTC' })
    expect(buttons(open)).toContain(LIST_CB.process(2))
    expect(open.text).not.toContain('✅')
    const done = renderListPage({
      items: [item()],
      page: 2,
      total: 30,
      timeZone: 'UTC',
      processed: true,
    })
    expect(buttons(done)).not.toContain(LIST_CB.process(2))
    expect(done.text).toContain('✅ processed')
  })

  test('empty list: no Process button', () => {
    const r = renderListPage({ items: [], page: 0, total: 0, timeZone: 'UTC', processed: true })
    expect(buttons(r)).not.toContain(LIST_CB.process(0))
    expect(r.text).not.toContain('✅')
  })

  test('Next to process jumps to the first open page (not shown when already there)', () => {
    const base = { items: [item()], total: 50, timeZone: 'UTC', processed: true }
    expect(buttons(renderListPage({ ...base, page: 0, firstOpen: 3 }))).toContain(LIST_CB.page(3))
    const here = renderListPage({ ...base, page: 3, firstOpen: 3, processed: false })
    expect(here.reply_markup.inline_keyboard.flat().some((b) => b.text.startsWith('⏩'))).toBe(
      false
    )
    const none = renderListPage({ ...base, page: 0, firstOpen: -1 })
    expect(none.reply_markup.inline_keyboard.flat().some((b) => b.text.startsWith('⏩'))).toBe(
      false
    )
  })
})
