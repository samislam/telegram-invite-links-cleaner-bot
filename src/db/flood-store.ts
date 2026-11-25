/**
 * Persists the Telegram flood-wait deadline so a restart (crash loop, deploy, manual restart)
 * can never bypass a 429 pause — calling again during a flood wait is what escalates bans.
 */
import type { FloodStore } from '../telegram/rate-limiter'
import { getState, setState } from './bot-state'

const KEY = 'telegram-flood-until'

export const dbFloodStore: FloodStore = {
  async load() {
    return (await getState<number>(KEY)) ?? 0
  },
  async save(untilMs) {
    // never shorten an existing pause
    const current = (await getState<number>(KEY)) ?? 0
    if (untilMs > current) await setState(KEY, untilMs)
  },
}
