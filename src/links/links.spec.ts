import { describe, expect, test } from 'bun:test'
import type { MessageEntity } from 'telegraf/types'
import { extractChatLinks, extractLinks, normalizeUrl, toChatLink } from './links'

const any = { onlyJoinLinks: false }
const join = { onlyJoinLinks: true }

/** Build url entities for every occurrence of the given substrings. */
const msg = (text: string, urls: string[], extra: MessageEntity[] = []) => ({
  text,
  entities: [
    ...urls.map((u) => ({ type: 'url' as const, offset: text.indexOf(u), length: u.length })),
    ...extra,
  ],
})

describe('normalizeUrl — telegram links', () => {
  test('invite hash with dashes is kept whole (old regex cut at "-")', () => {
    expect(normalizeUrl('https://t.me/+AbC-dEf_123456', join)).toEqual({
      key: 't.me/+AbC-dEf_123456',
      display: 'https://t.me/+AbC-dEf_123456',
    })
  })

  test('addlist links are kept whole (old regex matched only "t.me/addlist")', () => {
    expect(normalizeUrl('t.me/addlist/xYz-123', join)?.key).toBe('t.me/addlist/xYz-123')
  })

  test('joinchat and +hash are the same invite', () => {
    expect(normalizeUrl('https://t.me/joinchat/AAAAAEm-xyz12345', join)?.key).toBe(
      't.me/+AAAAAEm-xyz12345'
    )
  })

  test('telegram.me / telegram.dog / www / http are canonicalised', () => {
    for (const raw of [
      'http://telegram.me/SomeChan',
      'telegram.dog/somechan',
      'www.t.me/somechan/',
    ]) {
      expect(normalizeUrl(raw, join)?.key).toBe('t.me/somechan')
    }
  })

  test('usernames are case-insensitive, invite hashes are not', () => {
    expect(normalizeUrl('t.me/MyChannel', join)?.key).toBe(
      normalizeUrl('t.me/mychannel', join)?.key
    )
    expect(normalizeUrl('t.me/+AbCdEfGh12', join)?.key).not.toBe(
      normalizeUrl('t.me/+abcdefgh12', join)?.key
    )
  })

  test('post links reduce to the channel in join-only mode, stay full otherwise', () => {
    expect(normalizeUrl('https://t.me/somechan/123', join)?.key).toBe('t.me/somechan')
    expect(normalizeUrl('https://t.me/somechan/123', any)?.key).toBe('t.me/somechan/123')
  })

  test('private post / feature links are not join links', () => {
    expect(normalizeUrl('https://t.me/c/123456/7', join)).toBeNull()
    expect(normalizeUrl('https://t.me/share/url?url=x', join)).toBeNull()
    expect(normalizeUrl('https://t.me/proxy?server=x', join)).toBeNull()
  })

  test('username.t.me and tg:// deep links', () => {
    expect(normalizeUrl('https://somechan.t.me', join)?.key).toBe('t.me/somechan')
    expect(normalizeUrl('tg://join?invite=AbC-dEf12345', join)?.key).toBe('t.me/+AbC-dEf12345')
    expect(normalizeUrl('tg://resolve?domain=SomeChan', join)?.key).toBe('t.me/somechan')
  })

  test('non-telegram links are ignored in join-only mode', () => {
    expect(normalizeUrl('https://example.com', join)).toBeNull()
  })
})

describe('normalizeUrl — any links', () => {
  test('protocol, www and trailing slash do not create duplicates', () => {
    const keys = [
      'https://www.example.com/page/',
      'example.com/page',
      'http://example.com/page',
    ].map((r) => normalizeUrl(r, any)?.key)
    expect(new Set(keys).size).toBe(1)
  })

  test('trailing punctuation and quotes are stripped', () => {
    expect(normalizeUrl('https://example.com/a.', any)?.display).toBe('https://example.com/a')
    expect(normalizeUrl('https://example.com/a”', any)?.display).toBe('https://example.com/a')
  })

  test('query string is part of the key', () => {
    expect(normalizeUrl('example.com/?a=1', any)?.key).not.toBe(
      normalizeUrl('example.com/?a=2', any)?.key
    )
  })

  test('non-http schemes are ignored', () => {
    expect(normalizeUrl('mailto:a@b.com', any)).toBeNull()
    expect(normalizeUrl('ftp://example.com/x', any)).toBeNull()
  })
})

describe('extractLinks', () => {
  test('uses url entities from text', () => {
    const m = msg('see https://t.me/+AbC-dEf12345 and example.com.', [
      'https://t.me/+AbC-dEf12345',
      'example.com',
    ])
    expect(extractLinks(m, any).map((l) => l.key)).toEqual(['t.me/+AbC-dEf12345', 'example.com'])
  })

  test('picks up hidden text_link entities', () => {
    const m = msg(
      'join here',
      [],
      [{ type: 'text_link', offset: 0, length: 9, url: 'https://t.me/+Hidden12345' }]
    )
    expect(extractLinks(m, join).map((l) => l.key)).toEqual(['t.me/+Hidden12345'])
  })

  test('reads captions (media messages)', () => {
    const caption = 'photo t.me/somechan'
    const m = {
      caption,
      caption_entities: [{ type: 'url' as const, offset: 6, length: 13 }],
    }
    expect(extractLinks(m, join).map((l) => l.key)).toEqual(['t.me/somechan'])
  })

  test('dedups within one message', () => {
    const m = msg('t.me/a_chan and https://t.me/A_Chan', ['t.me/a_chan', 'https://t.me/A_Chan'])
    expect(extractLinks(m, join)).toHaveLength(1)
  })

  test('handles emoji before links (UTF-16 offsets)', () => {
    const text = '🔥🔥 t.me/somechan'
    const m = { text, entities: [{ type: 'url' as const, offset: 5, length: 13 }] }
    expect(extractLinks(m, join).map((l) => l.key)).toEqual(['t.me/somechan'])
  })

  test('no entities → no links', () => {
    expect(extractLinks({ text: 'hello' }, any)).toEqual([])
  })
})

describe('toChatLink / extractChatLinks', () => {
  test('private invites and folders are chat links', () => {
    expect(toChatLink('https://t.me/+AbC-dEf12345')).toMatchObject({
      kind: 'invite',
      key: 't.me/+AbC-dEf12345',
    })
    expect(toChatLink('t.me/joinchat/AbC-dEf12345')).toMatchObject({
      kind: 'invite',
      key: 't.me/+AbC-dEf12345',
    })
    expect(toChatLink('t.me/addlist/xYz')).toMatchObject({ kind: 'addlist' })
  })

  test('t.me/name is a public candidate (needs verification), keeps original-case username', () => {
    expect(toChatLink('https://t.me/SomeChan')).toEqual({
      key: 't.me/somechan',
      display: 'https://t.me/SomeChan',
      kind: 'public',
      username: 'SomeChan',
    })
    // a post link counts as its channel
    expect(toChatLink('https://t.me/SomeChan/55')).toMatchObject({
      kind: 'public',
      key: 't.me/somechan',
    })
  })

  test('google, other sites, private posts and feature links are ignored', () => {
    for (const raw of [
      'https://google.com',
      'example.com/t.me/x',
      'https://t.me/c/123/4',
      'https://t.me/share/url?url=a',
    ]) {
      expect(toChatLink(raw)).toBeNull()
    }
  })

  test('extracts only chat links from a mixed message', () => {
    const text = 'https://google.com t.me/+AbC-dEf12345 t.me/SomeChan'
    const m = msg(text, ['https://google.com', 't.me/+AbC-dEf12345', 't.me/SomeChan'])
    expect(extractChatLinks(m).map((l) => l.kind)).toEqual(['invite', 'public'])
  })

  test('bot links with parameters are separate links', () => {
    const opts = { onlyJoinLinks: false }
    const a = normalizeUrl('https://t.me/SomeBot?start=abc', opts)?.key
    const b = normalizeUrl('https://t.me/SomeBot?start=xyz', opts)?.key
    const plain = normalizeUrl('https://t.me/SomeBot', opts)?.key
    expect(a).toBe('t.me/somebot?start=abc')
    expect(new Set([a, b, plain]).size).toBe(3)
    expect(normalizeUrl('t.me/SomeBot?start=abc', { onlyJoinLinks: true })?.key).toBe(
      't.me/somebot?start=abc'
    )
  })
})
