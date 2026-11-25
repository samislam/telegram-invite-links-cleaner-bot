/**
 * One-time move of links collected by the removed "spy" hub-group feature into CollectedLink.
 * The old collection is renamed (not dropped) to `processedspylinks_migrated` afterwards.
 */
import mongoose from 'mongoose'
import CollectedLink from '../db/collected-link.schema'
import { toChatLink } from '../links/links'

const OLD = 'processedspylinks'

export const migrateSpyLinks = async () => {
  const db = mongoose.connection.db
  if (!db) return
  const exists = await db.listCollections({ name: OLD }).hasNext()
  if (!exists) return

  const docs = await db.collection(OLD).find().toArray()
  let moved = 0
  for (const doc of docs) {
    const raw = typeof doc.display === 'string' ? doc.display : `https://${doc.link}`
    const link = toChatLink(raw)
    if (!link) continue
    const seenAt = doc.forwardedAt instanceof Date ? doc.forwardedAt : new Date()
    const res = await CollectedLink.updateOne(
      { key: link.key },
      {
        $setOnInsert: {
          display: link.display,
          kind: link.kind,
          username: link.username,
          status: link.kind === 'public' ? 'pending' : 'verified',
          firstSender: null,
          senderIds: [],
          sendCount: 1,
          firstSeenAt: seenAt,
          lastSeenAt: seenAt,
          checkAttempts: 0,
        },
      },
      { upsert: true }
    )
    if (res.upsertedCount) moved++
  }
  await db.collection(OLD).rename(`${OLD}_migrated`, { dropTarget: true })
  console.log(`[migrate] moved ${moved} link(s) from the old spy collection into /list`)
}
