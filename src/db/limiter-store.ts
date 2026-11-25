/**
 * Persists the rate limiter's state — flood-wait deadline, post-429 slow-down, blocked chats — so
 * a restart (crash loop, deploy, manual restart) can never bypass a pause or re-hammer a chat
 * that rejected the bot.
 */
import type { LimiterStore, PersistedLimiterState } from '../telegram/rate-limiter'
import { getState, setState } from './bot-state'

const KEY = 'telegram-limiter'
/** Written by an earlier version (flood deadline only). */
const LEGACY_FLOOD_KEY = 'telegram-flood-until'

export const dbLimiterStore: LimiterStore = {
  async load() {
    const state = await getState<PersistedLimiterState>(KEY)
    const legacyFlood = (await getState<number>(LEGACY_FLOOD_KEY)) ?? 0
    if (!state) return legacyFlood ? { floodUntil: legacyFlood } : null
    return { ...state, floodUntil: Math.max(state.floodUntil ?? 0, legacyFlood) }
  },
  async save(state) {
    // never shorten a persisted pause (e.g. if two writes race)
    const current = await getState<PersistedLimiterState>(KEY)
    await setState(KEY, {
      ...state,
      floodUntil: Math.max(state.floodUntil, current?.floodUntil ?? 0),
    })
  },
}
