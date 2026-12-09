import { describe, expect, test } from 'bun:test'
import { foundText, resultText } from './batch-report'

describe('batch report texts', () => {
  test('found text', () => {
    expect(foundText({ found: 11, fresh: 8 })).toBe(
      'Found 11 links\n3 duplicates\n8 new\n\nSending now the cleaned links...'
    )
  })

  test('found text without new links has no "sending" line; singulars', () => {
    expect(foundText({ found: 1, fresh: 0 })).toBe('Found 1 link\n1 duplicate\n0 new')
  })

  test('result text', () => {
    expect(resultText({ found: 11, fresh: 8 })).toBe(
      '✅ Successfully processed 11 links\n3 duplicates\n8 new'
    )
  })

  test('result text with failures', () => {
    expect(resultText({ found: 11, fresh: 8, failed: 2 })).toBe(
      '⚠️ Processed 11 links\n3 duplicates\n8 new\n2 failed to send'
    )
  })

  test('result text with known expired links', () => {
    expect(resultText({ found: 19, fresh: 3, expired: 4 })).toBe(
      '✅ Successfully processed 19 links\n12 duplicates\n3 new\n4 known expired — not sent'
    )
  })

  test('no "known expired" line when there are none', () => {
    expect(resultText({ found: 2, fresh: 2, expired: 0 })).toBe(
      '✅ Successfully processed 2 links\n0 duplicates\n2 new'
    )
  })
})
