import { describe, expect, test } from 'bun:test'
import { goodbyeText } from './private-only'

describe('goodbye message', () => {
  test('is at most 4 lines, says what the bot is, and links to it', () => {
    const text = goodbyeText('my_bot')
    expect(text.split('\n').length).toBeLessThanOrEqual(4)
    expect(text).toContain('https://t.me/my_bot')
    expect(text).toContain('private')
  })
})
