/**
 * Routes EVERY Telegram Bot API call through the rate limiter.
 *
 * Telegraf builds a fresh `Telegram` client per update (that's what `ctx.telegram` / `ctx.reply`
 * use), so patching only `bot.telegram` would let replies bypass the limiter. We patch the
 * prototype instead. `getUpdates` (long polling) is exempt: it is a 50-second long poll that
 * would block the queue, it isn't counted against send limits, and Telegraf's polling loop
 * already honours `retry_after` on it.
 */
import { Telegram } from 'telegraf'
import { env } from '../service/validate-env'
import { TelegramRateLimiter, type ScheduleOptions } from './rate-limiter'
import { dbLimiterStore } from '../db/limiter-store'

const EXEMPT_METHODS = new Set(['getUpdates'])

/**
 * Per-method rules:
 * - getChat (username lookups) is among Telegram's most tightly limited operations, with its OWN
 *   limit: never retry it after a 429, and don't freeze the whole bot for it (sending links is a
 *   different limit) — the verifier backs off on its own, for much longer.
 * - answerCallbackQuery is useless after ~10 s (the button spinner is gone): drop it instead of
 *   sending a pile of stale answers when a flood wait ends.
 */
const METHOD_OPTIONS: Record<string, ScheduleOptions> = {
  getChat: { retryOn429: false, isolatedFlood: true },
  answerCallbackQuery: { staleAfterMs: 10_000 },
}

type CallApi = Telegram['callApi']
// always invoked as originalCallApi.call(telegramInstance, …), so `this` is bound correctly
// eslint-disable-next-line @typescript-eslint/unbound-method
const originalCallApi: CallApi = Telegram.prototype.callApi

export const limiter = new TelegramRateLimiter({
  globalIntervalMs: env.TG_GLOBAL_INTERVAL_MS,
  privateChatIntervalMs: env.TG_PRIVATE_CHAT_INTERVAL_MS,
  groupChatIntervalMs: env.TG_GROUP_CHAT_INTERVAL_MS,
  maxRetries: env.TG_MAX_RETRIES,
  maxQueuePerChat: env.TG_MAX_QUEUE_PER_CHAT,
  maxQueueTotal: env.TG_MAX_QUEUE_TOTAL,
  store: dbLimiterStore,
})

let installed = false

export const installRateLimiter = () => {
  if (installed) return
  installed = true
  Telegram.prototype.callApi = function (this: Telegram, method, payload, options) {
    if (EXEMPT_METHODS.has(method)) return originalCallApi.call(this, method, payload, options)
    const chatId = (payload as { chat_id?: unknown } | undefined)?.chat_id
    return limiter.schedule<unknown>(
      method,
      chatId,
      () => originalCallApi.call(this, method, payload, options),
      METHOD_OPTIONS[method]
    ) as ReturnType<CallApi>
  } as CallApi
}

/**
 * Schedule a call whose payload is built at EXECUTION time (used to batch deletions: the ids
 * accumulated while waiting in the queue all go into one request). Bypasses the patched method
 * so it isn't queued twice.
 */
export const scheduleLazyCall = <T>(
  telegram: Telegram,
  method: Parameters<CallApi>[0],
  chatId: number | string,
  buildPayload: () => object | null
): Promise<T | null> => {
  // built once, on first execution — a retry (after 429/5xx) must resend the SAME payload
  let payload: object | null | undefined
  return limiter.schedule(method, chatId, async () => {
    if (payload === undefined) payload = buildPayload()
    if (!payload) return null
    return (await originalCallApi.call(telegram, method, payload as never)) as T
  })
}
