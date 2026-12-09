import { describe, expect, test } from 'bun:test'
import { TelegramError } from 'telegraf'
import {
  ChatBlockedError,
  QueueFullError,
  StaleCallError,
  TelegramRateLimiter,
  type LimiterStore,
  type PersistedLimiterState,
} from './rate-limiter'

const flood = (retryAfter: number) =>
  new TelegramError({
    error_code: 429,
    description: 'Too Many Requests: retry after ' + retryAfter,
    parameters: { retry_after: retryAfter },
  })

const forbidden = () =>
  new TelegramError({ error_code: 403, description: 'Forbidden: bot was blocked by the user' })

const memoryStore = (initial: Partial<PersistedLimiterState> | null = null) => {
  let state: Partial<PersistedLimiterState> | null = initial
  const store: LimiterStore = {
    load: async () => state,
    save: async (s) => void (state = s),
  }
  return { store, get: () => state }
}

const make = (over: Partial<ConstructorParameters<typeof TelegramRateLimiter>[0]> = {}) =>
  new TelegramRateLimiter({
    globalIntervalMs: 0,
    privateChatIntervalMs: 40,
    groupChatIntervalMs: 80,
    maxRetries: 3,
    maxQueuePerChat: 100,
    maxQueueTotal: 1000,
    secondMs: 10, // "1 second" = 10 ms so tests are fast
    log: () => {},
    ...over,
  })

describe('TelegramRateLimiter — pacing', () => {
  test('paces calls to the same private chat', async () => {
    const limiter = make()
    await limiter.start()
    const times: number[] = []
    await Promise.all(
      [1, 2, 3].map(() => limiter.schedule('sendMessage', 42, async () => times.push(Date.now())))
    )
    limiter.stop()
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(38)
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(38)
  })

  test('groups are paced slower than private chats', async () => {
    const limiter = make()
    await limiter.start()
    const times: number[] = []
    await Promise.all(
      [1, 2].map(() => limiter.schedule('sendMessage', -100123, async () => times.push(Date.now())))
    )
    limiter.stop()
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(78)
  })

  test('different chats do not wait for each other', async () => {
    const limiter = make()
    await limiter.start()
    const t0 = Date.now()
    await Promise.all([1, 2, 3].map((id) => limiter.schedule('sendMessage', id, async () => {})))
    limiter.stop()
    expect(Date.now() - t0).toBeLessThan(35)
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

describe('TelegramRateLimiter — 429 flood waits', () => {
  test('pauses EVERY chat for retry_after (+margin), persists it, then retries', async () => {
    const mem = memoryStore()
    const limiter = make({ store: mem.store })
    await limiter.start()

    let calls = 0
    const t0 = Date.now()
    const first = limiter.schedule('sendMessage', 1, async () => {
      if (++calls === 1) throw flood(5) // 5 "s" = 50 ms → pause ≥ (5*1.2+2)*10 = 80 ms
      return 'ok'
    })
    await Bun.sleep(5)
    let otherAt = 0
    const other = limiter.schedule('sendMessage', 2, async () => void (otherAt = Date.now()))

    expect(await first).toBe('ok')
    await other
    limiter.stop()

    expect(calls).toBe(2)
    expect(mem.get()?.floodUntil).toBeGreaterThan(t0)
    expect(otherAt - t0).toBeGreaterThanOrEqual(75)
  })

  test('honours a persisted flood wait on start (restart cannot bypass it)', async () => {
    const until = Date.now() + 80
    const limiter = make({ store: memoryStore({ floodUntil: until }).store })
    await limiter.start()
    let ranAt = 0
    await limiter.schedule('getMe', undefined, async () => void (ranAt = Date.now()))
    limiter.stop()
    expect(ranAt).toBeGreaterThanOrEqual(until)
  })

  test('retryOn429:false → the call is NOT retried (but everything still pauses)', async () => {
    const limiter = make()
    await limiter.start()
    let calls = 0
    const p = limiter.schedule(
      'getChat',
      '@x',
      async () => {
        calls++
        throw flood(3)
      },
      { retryOn429: false }
    )
    const results = await Promise.allSettled([p])
    expect(results[0].status).toBe('rejected')
    expect(calls).toBe(1)
    expect(limiter.floodRemainingMs).toBeGreaterThan(0)
    limiter.stop()
  })

  test('isolatedFlood: a 429 on a lookup pauses nothing else (and is not retried)', async () => {
    const { store, get } = memoryStore()
    const limiter = make({ store })
    await limiter.start()
    let lookups = 0
    const lookup = limiter.schedule(
      'getChat',
      '@x',
      async () => {
        lookups++
        throw flood(500)
      },
      { retryOn429: false, isolatedFlood: true }
    )
    expect((await Promise.allSettled([lookup]))[0].status).toBe('rejected')
    expect(lookups).toBe(1)
    expect(limiter.floodRemainingMs).toBe(0)
    expect(get()?.floodUntil ?? 0).toBe(0)
    // a message to someone goes out right away
    const started = Date.now()
    await limiter.schedule('sendMessage', 42, async () => 'ok')
    expect(Date.now() - started).toBeLessThan(200)
    limiter.stop()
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

  test('after a 429 the pace stays slower for a while (time-based decay, not per call)', async () => {
    // half-life 10 s → effectively constant during the test
    const limiter = make({ penaltyHalfLifeMs: 10_000 })
    await limiter.start()
    let first = true
    await limiter.schedule('sendMessage', 1, async () => {
      if (first) {
        first = false
        throw flood(0)
      }
    })
    // many successful calls must NOT erase the slow-down
    const times: number[] = []
    for (let i = 0; i < 4; i++) {
      await limiter.schedule('sendMessage', 1, async () => void times.push(Date.now()))
    }
    limiter.stop()
    const gaps = times.slice(1).map((t, i) => t - times[i])
    // lane penalty ×2 → ≥ 80 ms instead of 40 ms, for every gap
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(75)
  })

  test('the slow-down is persisted and restored', async () => {
    const mem = memoryStore()
    const a = make({ store: mem.store })
    await a.start()
    await a
      .schedule(
        'sendMessage',
        1,
        async () => {
          throw flood(0)
        },
        { retryOn429: false }
      )
      .catch(() => {})
    a.stop()
    expect(mem.get()?.penalty).toBeGreaterThan(1)
  })
})

describe('TelegramRateLimiter — chats that reject the bot', () => {
  test('403 blocks the chat: later calls are rejected WITHOUT contacting Telegram', async () => {
    const mem = memoryStore()
    const limiter = make({ store: mem.store })
    await limiter.start()
    let calls = 0
    const a = limiter.schedule('sendMessage', 7, async () => {
      calls++
      throw forbidden()
    })
    const b = limiter.schedule('sendMessage', 7, async () => void calls++)
    const c = limiter.schedule('sendMessage', 8, async () => 'fine')
    const [ra, rb, rc] = await Promise.allSettled([a, b, c])
    expect(ra.status).toBe('rejected')
    expect(rb.status).toBe('rejected')
    expect(rc).toEqual({ status: 'fulfilled', value: 'fine' })

    // a NEW call after the 403 (e.g. the next link of a sequential batch)
    const later = await Promise.allSettled([
      limiter.schedule('sendMessage', 7, async () => void calls++),
    ])
    expect((later[0] as PromiseRejectedResult).reason).toBeInstanceOf(ChatBlockedError)
    expect(calls).toBe(1)
    expect(Object.keys(mem.get()?.blocked ?? {})).toEqual(['chat:7'])
    limiter.stop()
  })

  test('unblock (user wrote again) re-enables the chat', async () => {
    const limiter = make()
    await limiter.start()
    limiter.block(7)
    expect(limiter.isBlocked(7)).toBe(true)
    expect(limiter.unblock(7)).toBe(true)
    expect(await limiter.schedule('sendMessage', 7, async () => 'ok')).toBe('ok')
    expect(limiter.unblock(7)).toBe(false)
    limiter.stop()
  })

  test('blocked chats survive a restart', async () => {
    const limiter = make({
      store: memoryStore({ blocked: { 'chat:7': Date.now() + 60_000 } }).store,
    })
    await limiter.start()
    expect(limiter.isBlocked(7)).toBe(true)
    limiter.stop()
  })

  test('block() also drops calls already queued for that chat', async () => {
    const limiter = make({ store: memoryStore({ floodUntil: Date.now() + 50 }).store })
    await limiter.start() // paused → the call stays queued
    let ran = false
    const p = limiter.schedule('sendMessage', 9, async () => void (ran = true))
    limiter.block(9)
    await expect(p).rejects.toBeInstanceOf(ChatBlockedError)
    expect(ran).toBe(false)
    limiter.stop()
  })

  test('@username lookups are never blocked (no unbounded blocked list)', async () => {
    const limiter = make()
    await limiter.start()
    await limiter
      .schedule('getChat', '@someone', async () => {
        throw new TelegramError({ error_code: 400, description: 'Bad Request: chat not found' })
      })
      .catch(() => {})
    expect(limiter.isBlocked('@someone')).toBe(false)
    limiter.stop()
  })
})

describe('TelegramRateLimiter — queues', () => {
  test('stale calls are dropped instead of sent late', async () => {
    const limiter = make({ store: memoryStore({ floodUntil: Date.now() + 60 }).store })
    await limiter.start()
    let ran = false
    const p = limiter.schedule('answerCallbackQuery', undefined, async () => void (ran = true), {
      staleAfterMs: 20,
    })
    await expect(p).rejects.toBeInstanceOf(StaleCallError)
    expect(ran).toBe(false)
    limiter.stop()
  })

  test('rejects when a chat queue is full', async () => {
    const limiter = make({ maxQueuePerChat: 1 })
    void limiter.schedule('sendMessage', 1, async () => {}).catch(() => {})
    await expect(limiter.schedule('sendMessage', 1, async () => {})).rejects.toBeInstanceOf(
      QueueFullError
    )
    limiter.stop()
  })

  test('rejects when the TOTAL queue is full', async () => {
    const limiter = make({ maxQueueTotal: 2 })
    void limiter.schedule('sendMessage', 1, async () => {}).catch(() => {})
    void limiter.schedule('sendMessage', 2, async () => {}).catch(() => {})
    await expect(limiter.schedule('sendMessage', 3, async () => {})).rejects.toBeInstanceOf(
      QueueFullError
    )
    limiter.stop()
  })

  test('4xx (non-429, non-403) errors are not retried and do not block', async () => {
    const limiter = make()
    await limiter.start()
    let calls = 0
    const p = limiter.schedule('deleteMessage', 1, async () => {
      calls++
      throw new TelegramError({ error_code: 400, description: 'message to delete not found' })
    })
    await expect(p).rejects.toBeInstanceOf(TelegramError)
    expect(calls).toBe(1)
    expect(limiter.isBlocked(1)).toBe(false)
    limiter.stop()
  })
})
