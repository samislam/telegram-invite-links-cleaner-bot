import { describe, expect, test } from 'bun:test'
import { TelegramError } from 'telegraf'
import { QueueFullError, TelegramRateLimiter, type FloodStore } from './rate-limiter'

const flood = (retryAfter: number) =>
  new TelegramError({
    error_code: 429,
    description: 'Too Many Requests: retry after ' + retryAfter,
    parameters: { retry_after: retryAfter },
  })

const forbidden = () =>
  new TelegramError({ error_code: 403, description: 'Forbidden: bot was blocked' })

const make = (over: Partial<ConstructorParameters<typeof TelegramRateLimiter>[0]> = {}) =>
  new TelegramRateLimiter({
    globalIntervalMs: 0,
    privateChatIntervalMs: 40,
    groupChatIntervalMs: 80,
    maxRetries: 3,
    maxQueuePerChat: 100,
    secondMs: 10, // "1 second" = 10 ms so tests are fast
    log: () => {},
    ...over,
  })

describe('TelegramRateLimiter', () => {
  test('paces calls to the same private chat', async () => {
    const limiter = make()
    await limiter.start()
    const times: number[] = []
    await Promise.all(
      [1, 2, 3].map(() => limiter.schedule('sendMessage', 42, async () => times.push(Date.now())))
    )
    limiter.stop()
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(38)
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(38)
  })

  test('groups are paced slower than private chats', async () => {
    const limiter = make()
    await limiter.start()
    const times: number[] = []
    await Promise.all(
      [1, 2].map(() => limiter.schedule('sendMessage', -100123, async () => times.push(Date.now())))
    )
    limiter.stop()
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(78)
  })

  test('different chats do not wait for each other', async () => {
    const limiter = make()
    await limiter.start()
    const t0 = Date.now()
    await Promise.all([1, 2, 3].map((id) => limiter.schedule('sendMessage', id, async () => {})))
    limiter.stop()
    expect(Date.now() - t0).toBeLessThan(35)
  })

  test('on 429: pauses EVERY chat for retry_after (+margin), persists it, then retries', async () => {
    let saved = 0
    const store: FloodStore = { load: async () => 0, save: async (u) => void (saved = u) }
    const limiter = make({ floodStore: store })
    await limiter.start()

    let calls = 0
    const t0 = Date.now()
    const first = limiter.schedule('sendMessage', 1, async () => {
      if (++calls === 1) throw flood(5) // 5 "s" = 50 ms → pause ≥ (5*1.2+2)*10 = 80 ms
      return 'ok'
    })
    // a call to a DIFFERENT chat queued during the flood must also wait
    await Bun.sleep(5)
    let otherAt = 0
    const other = limiter.schedule('sendMessage', 2, async () => void (otherAt = Date.now()))

    expect(await first).toBe('ok')
    await other
    limiter.stop()

    expect(calls).toBe(2)
    expect(saved).toBeGreaterThan(t0)
    expect(otherAt - t0).toBeGreaterThanOrEqual(75)
  })

  test('honours a persisted flood wait on start (restart cannot bypass it)', async () => {
    const until = Date.now() + 80
    const limiter = make({ floodStore: { load: async () => until, save: async () => {} } })
    await limiter.start()
    let ranAt = 0
    await limiter.schedule('getMe', undefined, async () => void (ranAt = Date.now()))
    limiter.stop()
    expect(ranAt).toBeGreaterThanOrEqual(until)
  })

  test('gives up after maxRetries floods', async () => {
    const limiter = make({ maxRetries: 1 })
    await limiter.start()
    let calls = 0
    const p = limiter.schedule('sendMessage', 1, async () => {
      calls++
      throw flood(0)
    })
    await expect(p).rejects.toBeInstanceOf(TelegramError)
    limiter.stop()
    expect(calls).toBe(2)
  })

  test('on 403 the chat queue is dropped, other chats continue', async () => {
    const limiter = make()
    await limiter.start()
    const a = limiter.schedule('sendMessage', 7, async () => {
      throw forbidden()
    })
    const b = limiter.schedule('sendMessage', 7, async () => 'never')
    const c = limiter.schedule('sendMessage', 8, async () => 'fine')
    const [ra, rb, rc] = await Promise.allSettled([a, b, c])
    limiter.stop()
    expect(ra.status).toBe('rejected')
    expect(rb.status).toBe('rejected')
    expect(rc).toEqual({ status: 'fulfilled', value: 'fine' })
  })

  test('4xx (non-429) errors are not retried', async () => {
    const limiter = make()
    await limiter.start()
    let calls = 0
    const p = limiter.schedule('deleteMessage', 1, async () => {
      calls++
      throw new TelegramError({ error_code: 400, description: 'message not found' })
    })
    await expect(p).rejects.toBeInstanceOf(TelegramError)
    limiter.stop()
    expect(calls).toBe(1)
  })

  test('rejects when a chat queue is full', async () => {
    const limiter = make({ maxQueuePerChat: 1 })
    // not started → nothing drains
    void limiter.schedule('sendMessage', 1, async () => {}).catch(() => {})
    await expect(limiter.schedule('sendMessage', 1, async () => {})).rejects.toBeInstanceOf(
      QueueFullError
    )
    limiter.stop()
  })

  test('preserves order within a chat, even across a retry', async () => {
    const limiter = make()
    await limiter.start()
    const order: number[] = []
    let failedOnce = false
    await Promise.all([
      limiter.schedule('sendMessage', 1, async () => {
        if (!failedOnce) {
          failedOnce = true
          throw flood(0)
        }
        order.push(1)
      }),
      limiter.schedule('sendMessage', 1, async () => void order.push(2)),
      limiter.schedule('sendMessage', 1, async () => void order.push(3)),
    ])
    limiter.stop()
    expect(order).toEqual([1, 2, 3])
  })
})
