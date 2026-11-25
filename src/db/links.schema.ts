import mongoose from 'mongoose'

export interface IProcessedLink {
  chatId: number
  /** Normalized dedup key (see src/links/links.ts). */
  link: string
  /** The form posted back to the chat. */
  display?: string
  timestamp: Date
  username?: string | null
  userId?: number | null
  /** The bot's message id; null while the post is still queued (a "claim"). */
  messageId?: number | null
}

const processedLinkSchema = new mongoose.Schema<IProcessedLink>({
  chatId: { type: Number, required: true },
  link: { type: String, required: true },
  display: { type: String },
  timestamp: { type: Date, default: Date.now },
  username: { type: String },
  userId: { type: Number },
  messageId: { type: Number, default: null },
})

// one record per (chatId, link) — inserting is how a link is atomically "claimed"
processedLinkSchema.index({ chatId: 1, link: 1 }, { unique: true })

export default mongoose.model<IProcessedLink>('ProcessedLink', processedLinkSchema)
