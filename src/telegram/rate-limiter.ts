/**
 * Telegram Bot API rate limiter — the single gate every outgoing API call passes through.
 *
 * Why this exists: Telegram punishes bots that keep calling after a `429 Too Many Requests`
 * (flood wait). Repeated violations escalate from short waits to long waits to the bot being
 * limited or deleted. The rules enforced here:
 *
 * 1. ONE request in flight at a time, bot-wide, with a minimum gap between requests (Telegram's
 *    ceiling is ~30 req/s; we stay well under it).
 * 2. Per-chat pacing: private chats ≥ ~1 s apart, groups/channels/@usernames ≥ ~4 s apart
 *    (Telegram: ~1 msg/s per chat, 20 msgs/min per group).
 * 3. On 429, EVERYTHING stops for `retry_after` × 1.2 + 2 s. The pause is persisted so a restart
 *    cannot bypass it. Pacing is then slowed (×2 per 429, up to ×8) and only recovers with TIME
 *    (the extra slowness halves every 15 min), also persisted — so the bot never snaps back to
 *    the pace that caused the 429.
 * 4. Calls marked `retryOn429: false` (e.g. username lookups) are never retried after a 429.
 *    Calls marked `isolatedFlood: true` (username lookups — a separate Telegram limit) pause only
 *    themselves on a 429: no global pause, no global slow-down. Their caller backs off on its own
 *    (the verifier pauses lookups for a long, persisted while). A 429 on anything else still
 *    stops EVERYTHING.
 * 5. On 403 / "chat not found" the chat is BLOCKED (persisted, 24 h): every later call to it is
 *    rejected locally without contacting Telegram, until the user writes to the bot again.
 * 6. Bounded queues (per chat and in total), and calls that would be stale by the time they run
 *    (e.g. callback answers) are dropped instead of sent late.
 */
import { TelegramError } from 'telegraf'

export interface PersistedLimiterState {
  floodUntil: number
  /** Global slow-down multiplier at `penaltyAt` (decays with time). */
  penalty: number
  penaltyAt: number
  /** laneKey → blocked-until (ms). */
  blocked: Record<string, number>
}

export interface LimiterStore {
  load(): Promise<Partial<PersistedLimiterState> | null>
  save(state: PersistedLimiterState): Promise<void>
}

export interface RateLimiterOptions {
  /** Minimum gap between ANY two requests (ms). */
  globalIntervalMs: number
  /** Minimum gap between two requests to the same private chat (ms). */
  privateChatIntervalMs: number
  /** Minimum gap between two requests to the same group/channel/@username (ms). */
  groupChatIntervalMs: number
  /** Retries for 429 / 5xx / network errors before giving up on a request. */
  maxRetries: number
  /** Max queued requests per chat; beyond this new requests are rejected. */
  maxQueuePerChat: number
  /** Max queued requests in total. */
  maxQueueTotal: number
  /** Time for the post-429 slow-down to halve (ms). Default 15 min. */
  penaltyHalfLifeMs?: number
  /** How long a 403'd chat stays blocked (ms). Default 24 h. */
  blockMs?: number
  store?: LimiterStore
  /** Length of one "second" in ms — only overridden by tests. */
  secondMs?: number
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

export interface ScheduleOptions {
  /** false → a 429 fails the call immediately (after pausing everything) instead of retrying. */
  retryOn429?: boolean
  /**
   * true → a 429 on this call is its OWN limit (e.g. username lookups): it fails at once, and
   * nothing else is paused or slowed. Use only with a caller that backs off by itself.
   */
  isolatedFlood?: boolean
  /** Drop the call (without sending) if it hasn't started within this many ms. */
  staleAfterMs?: number
}

export class QueueFullError extends Error {
  constructor(scope: string) {
    super(`Rate-limiter queue full (${scope}); request rejected`)
    this.name = 'QueueFullError'
  }
}

export class LimiterStoppedError extends Error {
  constructor() {
    super('Rate limiter stopped')
    this.name = 'LimiterStoppedError'
  }
}

/** The chat rejected us (403 / not found) — rejected locally, Telegram is not contacted. */
export class ChatBlockedError extends Error {
  constructor(lane: string) {
    super(`Chat ${lane} is blocked after a 403/not-found; call not sent`)
    this.name = 'ChatBlockedError'
  }
}

export class StaleCallError extends Error {
  constructor(method: string) {
    super(`${method} dropped: too old to be useful`)
    this.name = 'StaleCallError'
  }
}

interface Job {
  method: string
  run: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
  attempts: number
  retryOn429: boolean
  isolatedFlood: boolean
  expiresAt: number
}

interface Lane {
  key: string
  interval: number
  queue: Job[]
  nextAt: number
  penalty: number
  penaltyAt: number
}

const MAX_PENALTY = 8
const FLOOD_MARGIN = 1.2
const FLOOD_EXTRA_SECONDS = 2
const DEFAULT_RETRY_AFTER_SECONDS = 15
const MAX_NETWORK_BACKOFF_SECONDS = 60
const DEFAULT_HALF_LIFE_MS = 15 * 60_000
const DEFAULT_BLOCK_MS = 24 * 60 * 60_000

const GLOBAL_LANE = 'global'

export const laneKeyFor = (chatId: unknown): string =>
  typeof chatId === 'number' || (typeof chatId === 'string' && chatId !== '')
    ? `chat:${chatId}`
    : GLOBAL_LANE

/** Positive ids are users (private chats); negative ids and @usernames are groups/channels. */
const isPrivateChat = (chatId: unknown) =>
  typeof chatId === 'number' ? chatId > 0 : typeof chatId === 'string' && /^\d+$/.test(chatId)

/** Only numeric chat ids get blocked (not @username lookups). */
const isNumericLane = (key: string) => /^chat:-?\d+$/.test(key)

export const isFloodError = (err: unknown): err is TelegramError =>
  err instanceof TelegramError && err.code === 429

/** The chat itself rejected us: blocked/kicked/deactivated (403) or gone (400 chat not found). */
export const isChatRejection = (err: unknown) =>
  err instanceof TelegramError &&
  (err.code === 403 || (err.code === 400 && /chat not found/i.test(err.description)))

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
  private readonly blocked = new Map<string, number>()
  private floodUntil = 0
  private globalNextAt = 0
  private globalPenalty = 1
  private globalPenaltyAt = 0
  private total = 0
  private wake: (() => void) | null = null
  private running = false
  private stopped = false
  private readonly secondMs: number
  private readonly halfLife: number
  private readonly blockMs: number
  private readonly log: NonNullable<RateLimiterOptions['log']>

  constructor(private readonly opts: RateLimiterOptions) {
    this.secondMs = opts.secondMs ?? 1000
    this.halfLife = opts.penaltyHalfLifeMs ?? DEFAULT_HALF_LIFE_MS
    this.blockMs = opts.blockMs ?? DEFAULT_BLOCK_MS
    this.log = opts.log ?? ((level, msg) => console[level](`[rate-limiter] ${msg}`))
  }

  /** Load persisted state (flood pause, slow-down, blocked chats) and start the pump. */
  async start() {
    const saved = await this.opts.store?.load()
    if (saved) {
      const now = Date.now()
      this.floodUntil = saved.floodUntil ?? 0
      this.globalPenalty = saved.penalty ?? 1
      this.globalPenaltyAt = saved.penaltyAt ?? now
      for (const [key, until] of Object.entries(saved.blocked ?? {})) {
        if (until > now) this.blocked.set(key, until)
      }
      const remaining = this.floodUntil - now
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
    this.total = 0
    this.wake?.()
    return dropped
  }

  get pending(): number {
    return this.total
  }

  /** Remaining flood-wait in ms (0 when not paused). */
  get floodRemainingMs(): number {
    return Math.max(0, this.floodUntil - Date.now())
  }

  isBlocked(chatId: unknown): boolean {
    const until = this.blocked.get(laneKeyFor(chatId))
    return until !== undefined && until > Date.now()
  }

  /** Mark a chat as rejecting the bot (e.g. Telegram told us the user blocked it). */
  block(chatId: unknown) {
    const key = laneKeyFor(chatId)
    if (!isNumericLane(key)) return
    this.blocked.set(key, Date.now() + this.blockMs)
    const lane = this.lanes.get(key)
    if (lane) this.dropDeadJobs(lane, Date.now())
    this.log('info', `${key} blocked the bot; calls to it suspended`)
    void this.persist()
  }

  /** The user wrote to us again → they unblocked the bot. Returns true if it was blocked. */
  unblock(chatId: unknown): boolean {
    const key = laneKeyFor(chatId)
    if (!this.blocked.delete(key)) return false
    this.log('info', `${key} unblocked (user wrote to the bot again)`)
    void this.persist()
    return true
  }

  schedule<T>(
    method: string,
    chatId: unknown,
    run: () => Promise<T>,
    options: ScheduleOptions = {}
  ): Promise<T> {
    if (this.stopped) return Promise.reject(new LimiterStoppedError())
    const key = laneKeyFor(chatId)
    if (this.isBlocked(chatId)) return Promise.reject(new ChatBlockedError(key))
    if (this.total >= this.opts.maxQueueTotal) return Promise.reject(new QueueFullError('total'))

    let lane = this.lanes.get(key)
    if (!lane) {
      const interval =
        key === GLOBAL_LANE
          ? 0
          : isPrivateChat(chatId)
            ? this.opts.privateChatIntervalMs
            : this.opts.groupChatIntervalMs
      lane = { key, interval, queue: [], nextAt: 0, penalty: 1, penaltyAt: Date.now() }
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
        retryOn429: options.retryOn429 ?? true,
        isolatedFlood: options.isolatedFlood ?? false,
        expiresAt: options.staleAfterMs ? Date.now() + options.staleAfterMs : Infinity,
      })
      this.total++
      this.wake?.()
    })
  }

  // ---------------------------------------------------------------------------------------------

  /** Current multiplier: decays towards 1 with time (halves every `halfLife`). */
  private decayed(penalty: number, since: number, now: number) {
    if (penalty <= 1) return 1
    return 1 + (penalty - 1) * 0.5 ** ((now - since) / this.halfLife)
  }

  private persist() {
    const store = this.opts.store
    if (!store) return Promise.resolve()
    return store
      .save({
        floodUntil: this.floodUntil,
        penalty: this.globalPenalty,
        penaltyAt: this.globalPenaltyAt,
        blocked: Object.fromEntries(this.blocked),
      })
      .catch((err) => this.log('error', `failed to persist limiter state: ${String(err)}`))
  }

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

  /** Reject queued jobs that went stale or whose chat got blocked — without calling Telegram. */
  private dropDeadJobs(lane: Lane, now: number) {
    const blocked = this.isBlocked(lane.key.slice('chat:'.length))
    lane.queue = lane.queue.filter((job) => {
      if (blocked) {
        job.reject(new ChatBlockedError(lane.key))
      } else if (job.expiresAt <= now) {
        job.reject(new StaleCallError(job.method))
      } else {
        return true
      }
      this.total--
      return false
    })
  }

  /** Ready lane with the earliest `nextAt` (oldest-waiting first → fair across chats). */
  private pickLane(now: number): { lane?: Lane; waitMs: number } {
    let best: Lane | undefined
    let soonest = Infinity
    for (const [key, lane] of this.lanes) {
      this.dropDeadJobs(lane, now)
      if (lane.queue.length === 0) {
        // forget idle lanes once their pacing window has passed and the slow-down wore off
        if (lane.nextAt <= now && this.decayed(lane.penalty, lane.penaltyAt, now) < 1.01) {
          this.lanes.delete(key)
        }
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
      this.total--
      await this.execute(lane, job)
    }
  }

  private async execute(lane: Lane, job: Job) {
    job.attempts++
    try {
      const result = await job.run()
      this.afterCall(lane)
      job.resolve(result)
    } catch (err) {
      this.afterCall(lane)
      await this.handleError(lane, job, err)
    }
  }

  private afterCall(lane: Lane) {
    const now = Date.now()
    const g = this.decayed(this.globalPenalty, this.globalPenaltyAt, now)
    const l = this.decayed(lane.penalty, lane.penaltyAt, now)
    this.globalNextAt = now + this.opts.globalIntervalMs * g
    lane.nextAt = now + lane.interval * l
  }

  private async handleError(lane: Lane, job: Job, err: unknown) {
    if (isFloodError(err) && job.isolatedFlood) {
      // its own Telegram limit (username lookups): fail it, keep everything else running
      this.log(
        'warn',
        `429 on ${job.method} (${lane.key}): retry_after=${err.parameters?.retry_after ?? '?'}s → only ${job.method} backs off, everything else keeps running`
      )
      return job.reject(err)
    }
    if (isFloodError(err)) {
      const now = Date.now()
      const retryAfter = err.parameters?.retry_after ?? DEFAULT_RETRY_AFTER_SECONDS
      const pauseMs = (retryAfter * FLOOD_MARGIN + FLOOD_EXTRA_SECONDS) * this.secondMs
      this.floodUntil = Math.max(this.floodUntil, now + pauseMs)
      lane.penalty = Math.min(MAX_PENALTY, this.decayed(lane.penalty, lane.penaltyAt, now) * 2)
      lane.penaltyAt = now
      this.globalPenalty = Math.min(
        MAX_PENALTY,
        this.decayed(this.globalPenalty, this.globalPenaltyAt, now) * 2
      )
      this.globalPenaltyAt = now
      this.log(
        'warn',
        `429 flood wait on ${job.method} (${lane.key}): retry_after=${retryAfter}s → ALL calls paused for ${Math.ceil(pauseMs / this.secondMs)}s, pacing slowed ×${this.globalPenalty.toFixed(1)}`
      )
      await this.persist()
      if (!job.retryOn429) return job.reject(err)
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

    if (isChatRejection(err) && isNumericLane(lane.key)) {
      // blocked / kicked / gone: remember it and never call this chat again until it writes to us
      this.blocked.set(lane.key, Date.now() + this.blockMs)
      const dropped = lane.queue.splice(0)
      this.total -= dropped.length
      this.log(
        'warn',
        `${lane.key} rejected the bot (${(err as TelegramError).description}); blocked, ${dropped.length} queued call(s) dropped`
      )
      for (const other of dropped) other.reject(new ChatBlockedError(lane.key))
      await this.persist()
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
    this.total++
  }
}
