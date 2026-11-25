/**
 * Telegram Bot API rate limiter — the single gate every outgoing API call passes through.
 *
 * Why this exists: Telegram punishes bots that keep calling after a `429 Too Many Requests`
 * (flood wait). Repeated violations escalate from short waits to long waits to the bot being
 * limited or deleted. The rules enforced here:
 *
 * 1. ONE request in flight at a time, account-wide, with a minimum gap between requests
 *    (Telegram's documented ceiling is ~30 req/s; we stay well under it).
 * 2. Per-chat pacing: private chats ≥ ~1 s apart, groups/channels ≥ ~3 s apart
 *    (documented limits: ~1 msg/s per chat, 20 msgs/min per group).
 * 3. On 429, EVERYTHING stops for `retry_after` (+ safety margin), the pause is persisted so a
 *    restart cannot bypass it, and pacing is slowed down (adaptive back-off that decays slowly).
 * 4. On 403 (user blocked the bot / bot kicked) the chat's queue is dropped — we never keep
 *    hammering a chat that rejected us.
 * 5. Bounded queues: a flooding user can't grow memory or the backlog without limit.
 */
import { TelegramError } from 'telegraf'

export interface FloodStore {
  load(): Promise<number>
  save(untilMs: number): Promise<void>
}

export interface RateLimiterOptions {
  /** Minimum gap between ANY two requests (ms). */
  globalIntervalMs: number
  /** Minimum gap between two requests to the same private chat (ms). */
  privateChatIntervalMs: number
  /** Minimum gap between two requests to the same group/channel (ms). */
  groupChatIntervalMs: number
  /** Retries for 429 / 5xx / network errors before giving up on a request. */
  maxRetries: number
  /** Max queued requests per chat; beyond this new requests are rejected. */
  maxQueuePerChat: number
  floodStore?: FloodStore
  /** Length of one "second" in ms — only overridden by tests. */
  secondMs?: number
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

export class QueueFullError extends Error {
  constructor(lane: string) {
    super(`Rate-limiter queue full for ${lane}; request rejected`)
    this.name = 'QueueFullError'
  }
}

export class LimiterStoppedError extends Error {
  constructor() {
    super('Rate limiter stopped')
    this.name = 'LimiterStoppedError'
  }
}

interface Job {
  method: string
  run: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
  attempts: number
}

interface Lane {
  key: string
  interval: number
  queue: Job[]
  nextAt: number
  /** Adaptive slow-down multiplier (1 = normal pace). */
  penalty: number
}

const MAX_PENALTY = 8
const PENALTY_DECAY = 0.95
const FLOOD_MARGIN = 1.2
const FLOOD_EXTRA_SECONDS = 2
const DEFAULT_RETRY_AFTER_SECONDS = 15
const MAX_NETWORK_BACKOFF_SECONDS = 60

const GLOBAL_LANE = 'global'

export const laneKeyFor = (chatId: unknown): string =>
  typeof chatId === 'number' || (typeof chatId === 'string' && chatId !== '')
    ? `chat:${chatId}`
    : GLOBAL_LANE

/** Positive ids are users (private chats); negative ids and @usernames are groups/channels. */
const isPrivateChat = (chatId: unknown) =>
  typeof chatId === 'number' ? chatId > 0 : typeof chatId === 'string' && /^\d+$/.test(chatId)

export const isFloodError = (err: unknown): err is TelegramError =>
  err instanceof TelegramError && err.code === 429

const isForbidden = (err: unknown) => err instanceof TelegramError && err.code === 403

const isTransient = (err: unknown) => {
  if (err instanceof TelegramError) return err.code >= 500
  const e = err as { name?: string; code?: string } | undefined
  return (
    e?.name === 'FetchError' ||
    e?.name === 'AbortError' ||
    ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE'].includes(
      e?.code ?? ''
    )
  )
}

export class TelegramRateLimiter {
  private readonly lanes = new Map<string, Lane>()
  private floodUntil = 0
  private globalNextAt = 0
  private globalPenalty = 1
  private wake: (() => void) | null = null
  private running = false
  private stopped = false
  private readonly secondMs: number
  private readonly log: NonNullable<RateLimiterOptions['log']>

  constructor(private readonly opts: RateLimiterOptions) {
    this.secondMs = opts.secondMs ?? 1000
    this.log = opts.log ?? ((level, msg) => console[level](`[rate-limiter] ${msg}`))
  }

  /** Load a persisted flood pause (so a restart can't bypass it) and start the pump. */
  async start() {
    if (this.opts.floodStore) {
      this.floodUntil = await this.opts.floodStore.load()
      const remaining = this.floodUntil - Date.now()
      if (remaining > 0) {
        this.log(
          'warn',
          `resuming persisted Telegram flood wait: all calls paused for ${Math.ceil(remaining / 1000)}s`
        )
      }
    }
    if (!this.running) {
      this.running = true
      void this.pump()
    }
  }

  /** Stop the pump; queued requests are rejected. Returns how many were dropped. */
  stop(): number {
    this.stopped = true
    let dropped = 0
    for (const lane of this.lanes.values()) {
      for (const job of lane.queue.splice(0)) {
        job.reject(new LimiterStoppedError())
        dropped++
      }
    }
    this.wake?.()
    return dropped
  }

  get pending(): number {
    let n = 0
    for (const lane of this.lanes.values()) n += lane.queue.length
    return n
  }

  /** Remaining flood-wait in ms (0 when not paused). */
  get floodRemainingMs(): number {
    return Math.max(0, this.floodUntil - Date.now())
  }

  schedule<T>(method: string, chatId: unknown, run: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new LimiterStoppedError())
    const key = laneKeyFor(chatId)
    let lane = this.lanes.get(key)
    if (!lane) {
      const interval =
        key === GLOBAL_LANE
          ? 0
          : isPrivateChat(chatId)
            ? this.opts.privateChatIntervalMs
            : this.opts.groupChatIntervalMs
      lane = { key, interval, queue: [], nextAt: 0, penalty: 1 }
      this.lanes.set(key, lane)
    }
    if (lane.queue.length >= this.opts.maxQueuePerChat) {
      return Promise.reject(new QueueFullError(key))
    }
    return new Promise<T>((resolve, reject) => {
      lane.queue.push({
        method,
        run,
        resolve: resolve as (v: unknown) => void,
        reject,
        attempts: 0,
      })
      this.wake?.()
    })
  }

  // ---------------------------------------------------------------------------------------------

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, Math.max(0, ms))
      function done() {
        clearTimeout(timer)
        resolve()
      }
      this.wake = done
    }).finally(() => {
      this.wake = null
    })
  }

  /** Ready lane with the earliest `nextAt` (oldest-waiting first → fair across chats). */
  private pickLane(now: number): { lane?: Lane; waitMs: number } {
    let best: Lane | undefined
    let soonest = Infinity
    for (const [key, lane] of this.lanes) {
      if (lane.queue.length === 0) {
        // forget idle lanes once their pacing window has passed (keeps the map small)
        if (lane.nextAt <= now && lane.penalty <= 1.01) this.lanes.delete(key)
        continue
      }
      if (lane.nextAt <= now) {
        if (!best || lane.nextAt < best.nextAt) best = lane
      } else {
        soonest = Math.min(soonest, lane.nextAt - now)
      }
    }
    return { lane: best, waitMs: best ? 0 : soonest }
  }

  private async pump() {
    while (!this.stopped) {
      const now = Date.now()

      if (this.floodUntil > now) {
        await this.sleep(this.floodUntil - now)
        continue
      }
      if (this.globalNextAt > now) {
        await this.sleep(this.globalNextAt - now)
        continue
      }

      const { lane, waitMs } = this.pickLane(now)
      if (!lane) {
        // nothing ready: wait for the next lane window, or (∞) until a new job arrives
        await this.sleep(Number.isFinite(waitMs) ? waitMs : 2_147_483_647)
        continue
      }

      const job = lane.queue.shift()!
      await this.execute(lane, job)
    }
  }

  private async execute(lane: Lane, job: Job) {
    job.attempts++
    try {
      const result = await job.run()
      this.afterCall(lane)
      lane.penalty = Math.max(1, lane.penalty * PENALTY_DECAY)
      this.globalPenalty = Math.max(1, this.globalPenalty * PENALTY_DECAY)
      job.resolve(result)
    } catch (err) {
      this.afterCall(lane)
      await this.handleError(lane, job, err)
    }
  }

  private afterCall(lane: Lane) {
    const now = Date.now()
    this.globalNextAt = now + this.opts.globalIntervalMs * this.globalPenalty
    lane.nextAt = now + lane.interval * lane.penalty
  }

  private async handleError(lane: Lane, job: Job, err: unknown) {
    if (isFloodError(err)) {
      const retryAfter = err.parameters?.retry_after ?? DEFAULT_RETRY_AFTER_SECONDS
      const pauseMs = (retryAfter * FLOOD_MARGIN + FLOOD_EXTRA_SECONDS) * this.secondMs
      this.floodUntil = Math.max(this.floodUntil, Date.now() + pauseMs)
      lane.penalty = Math.min(MAX_PENALTY, lane.penalty * 2)
      this.globalPenalty = Math.min(MAX_PENALTY, this.globalPenalty * 1.5)
      this.log(
        'warn',
        `429 flood wait on ${job.method} (${lane.key}): retry_after=${retryAfter}s → ALL calls paused for ${Math.ceil(pauseMs / this.secondMs)}s, pacing slowed ×${lane.penalty.toFixed(1)}`
      )
      try {
        await this.opts.floodStore?.save(this.floodUntil)
      } catch (saveErr) {
        this.log('error', `failed to persist flood wait: ${String(saveErr)}`)
      }
      return this.retryOrFail(lane, job, err)
    }

    if (isTransient(err)) {
      const backoffMs = Math.min(MAX_NETWORK_BACKOFF_SECONDS, 2 ** job.attempts) * this.secondMs
      lane.nextAt = Math.max(lane.nextAt, Date.now() + backoffMs)
      this.log(
        'warn',
        `transient error on ${job.method} (${lane.key}), backing off ${Math.round(backoffMs / this.secondMs)}s: ${String(err)}`
      )
      return this.retryOrFail(lane, job, err)
    }

    if (isForbidden(err) && lane.key !== GLOBAL_LANE) {
      // blocked / kicked: never keep calling a chat that rejected us
      const dropped = lane.queue.splice(0)
      if (dropped.length) {
        this.log('warn', `403 on ${lane.key}: dropping ${dropped.length} queued request(s)`)
      }
      for (const other of dropped) other.reject(err)
    }

    job.reject(err)
  }

  private retryOrFail(lane: Lane, job: Job, err: unknown) {
    if (job.attempts > this.opts.maxRetries) {
      this.log('error', `giving up on ${job.method} (${lane.key}) after ${job.attempts} attempts`)
      job.reject(err)
      return
    }
    // retry keeps its place at the head of the chat's queue (preserves message order)
    lane.queue.unshift(job)
  }
}
