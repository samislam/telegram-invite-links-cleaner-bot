/**
 * Persists the Telegram flood-wait deadline so a restart (crash loop, deploy, manual restart)
 * can never bypass a 429 pause — calling again during a flood wait is what escalates bans.
 */
import mongoose from 'mongoose'
import type { FloodStore } from '../telegram/rate-limiter'

interface IFloodState {
  _id: string
  until: Date
}

const floodStateSchema = new mongoose.Schema<IFloodState>({
  _id: { type: String, required: true },
  until: { type: Date, required: true },
})

const FloodState = mongoose.model<IFloodState>('FloodState', floodStateSchema)

const DOC_ID = 'telegram-bot-api'

export const mongoFloodStore: FloodStore = {
  async load() {
    const doc = await FloodState.findById(DOC_ID).lean()
    return doc ? doc.until.getTime() : 0
  },
  async save(untilMs) {
    await FloodState.updateOne(
      { _id: DOC_ID },
      { $max: { until: new Date(untilMs) } },
      { upsert: true }
    )
  },
}
