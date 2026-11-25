/**
 * Group/channel links sent to the bot by other users — what the owner browses with /list.
 * One document per link, globally (dedup across all senders).
 */
import mongoose from 'mongoose'
import type { ChatLinkKind } from '../links/links'

/**
 * - `verified`  shown in /list (invite/addlist links are verified on arrival)
 * - `pending`   public t.me/name waiting for the background getChat check
 * - `rejected`  public t.me/name that is a person/bot/nonexistent — hidden, never re-checked
 */
export type CollectedLinkStatus = 'verified' | 'pending' | 'rejected'

export interface ISender {
  id: number
  firstName?: string
  lastName?: string
  username?: string
  languageCode?: string
  isPremium?: boolean
}

export interface ICollectedLink {
  key: string
  display: string
  kind: ChatLinkKind
  username?: string
  status: CollectedLinkStatus
  /** From getChat (public links only). */
  chatTitle?: string
  chatType?: string
  firstSender?: ISender | null
  /** Distinct users who sent it. */
  senderIds: number[]
  sendCount: number
  firstSeenAt: Date
  lastSeenAt: Date
  checkedAt?: Date | null
  checkAttempts: number
  checkError?: string
  /** Earliest time a failed check may be retried. */
  nextCheckAt?: Date | null
}

const senderSchema = new mongoose.Schema<ISender>(
  {
    id: { type: Number, required: true },
    firstName: String,
    lastName: String,
    username: String,
    languageCode: String,
    isPremium: Boolean,
  },
  { _id: false }
)

const collectedLinkSchema = new mongoose.Schema<ICollectedLink>({
  key: { type: String, required: true, unique: true },
  display: { type: String, required: true },
  kind: { type: String, required: true, enum: ['invite', 'addlist', 'public'] },
  username: String,
  status: { type: String, required: true, enum: ['verified', 'pending', 'rejected'] },
  chatTitle: String,
  chatType: String,
  firstSender: { type: senderSchema, default: null },
  senderIds: { type: [Number], default: [] },
  sendCount: { type: Number, default: 0 },
  firstSeenAt: { type: Date, required: true },
  lastSeenAt: { type: Date, required: true },
  checkedAt: { type: Date, default: null },
  checkAttempts: { type: Number, default: 0 },
  checkError: String,
  nextCheckAt: { type: Date, default: null },
})

collectedLinkSchema.index({ status: 1, firstSeenAt: -1 }) // /list pages + verifier queue
collectedLinkSchema.index({ checkedAt: 1 }) // daily check budget

export default mongoose.model<ICollectedLink>('CollectedLink', collectedLinkSchema)
