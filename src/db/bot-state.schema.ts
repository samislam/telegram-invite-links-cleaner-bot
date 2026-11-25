/** Tiny persistent key/value store for bot state that must survive restarts. */
import mongoose from 'mongoose'

interface IBotState {
  _id: string
  value: unknown
}

const botStateSchema = new mongoose.Schema<IBotState>({
  _id: { type: String, required: true },
  value: { type: mongoose.Schema.Types.Mixed },
})

const BotState = mongoose.model<IBotState>('BotState', botStateSchema)

export const getState = async <T>(key: string): Promise<T | null> => {
  const doc = await BotState.findById(key).lean()
  return (doc?.value as T | undefined) ?? null
}

export const setState = async (key: string, value: unknown) => {
  await BotState.updateOne({ _id: key }, { value }, { upsert: true })
}

export const clearState = async (key: string) => {
  await BotState.deleteOne({ _id: key })
}

/** All states whose key starts with `prefix`. */
export const listStates = async <T>(prefix: string): Promise<{ key: string; value: T }[]> => {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const docs = await BotState.find({ _id: { $regex: `^${escaped}` } }).lean()
  return docs.map((d) => ({ key: d._id, value: d.value as T }))
}
