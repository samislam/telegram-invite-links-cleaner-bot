import mongoose from 'mongoose'

export interface IProcessedSpyLink {
  spyGroupId: number
  /** Normalized dedup key (see src/links/links.ts). */
  link: string
  display?: string
  /** When it was posted to the hub; null while still queued (resumed on restart). */
  forwardedAt: Date | null
}

const spyLinkSchema = new mongoose.Schema<IProcessedSpyLink>({
  spyGroupId: { type: Number, required: true },
  link: { type: String, required: true },
  display: { type: String },
  forwardedAt: { type: Date, default: null },
})

// UNIQUE per (spyGroupId, link)
spyLinkSchema.index({ spyGroupId: 1, link: 1 }, { unique: true })

export default mongoose.model<IProcessedSpyLink>('ProcessedSpyLink', spyLinkSchema)
