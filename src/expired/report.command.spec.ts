import { describe, expect, test } from 'bun:test'
import { extractLinks, extractLinksFromPlainText } from '../links/links'

// the command's link handling: a messy message → its links, keyed like the cleaner keys them
const message = (text: string) => {
  const entities: { type: 'url'; offset: number; length: number }[] = []
  const re = /https?:\/\/\S+/g
  for (let m = re.exec(text); m; m = re.exec(text))
    entities.push({ type: 'url', offset: m.index, length: m[0].length })
  return { text, entities }
}

describe('report_expired link extraction', () => {
  test('messy text: only the links, repeats once, joinchat = +', () => {
    const text = [
      '/report-expired',
      'Hi good morning',
      '',
      '234',
      '[mew]',
      '',
      'https://t.me/+FD2389HDvxx',
      'https://t.me/+FD2389HDvxx',
      'haha',
      'https://t.me/joinchat/FD2389SsDvx',
      'mew!!',
    ].join('\n')
    const links = extractLinks(message(text), { onlyJoinLinks: false })
    expect(links.map((l) => l.key)).toEqual(['t.me/+FD2389HDvxx', 't.me/+FD2389SsDvx'])
  })

  test('plain .txt file (the app export): same keys as typed links', () => {
    const file = [
      'https://t.me/+FD2389HDvxx',
      'https://t.me/joinchat/FD2389SsDvx',
      'https://t.me/addlist/AbC123',
      't.me/+FD2389HDvxx',
      'not a link',
      '',
    ].join('\n')
    const keys = extractLinksFromPlainText(file, { onlyJoinLinks: true }).map((l) => l.key)
    expect(keys).toEqual(['t.me/+FD2389HDvxx', 't.me/+FD2389SsDvx', 't.me/addlist/AbC123'])
  })
})
