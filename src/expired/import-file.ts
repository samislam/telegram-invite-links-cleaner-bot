/**
 * Bulk report without Telegram: drop a text file of links at data/report-expired.txt on the server and
 * (re)start the bot. On startup it runs exactly the /report_expired flow — saved as known expired, every
 * message where the bot sent one gets 👻, each affected user gets ONE notification — tells the owner the
 * result, and renames the file (…done-<time>.txt) so it never runs twice. data/ is never committed.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs'
import type { Telegram } from 'telegraf'
import { env } from '../service/validate-env'
import { extractLinksFromPlainText } from '../links/links'
import { okKeyboard } from '../cleaner/batch-report'
import { reportExpired, EXPIRED_REACTION } from './expired-links'
import { markEverywhere, planMarking } from './expired-marker'

export const IMPORT_FILE = 'data/report-expired.txt'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export const importExpiredFile = async (telegram: Telegram, path = IMPORT_FILE) => {
  if (!existsSync(path)) return
  const links = extractLinksFromPlainText(readFileSync(path, 'utf8'), {
    onlyJoinLinks: env.ONLY_JOIN_LINKS,
  })
  renameSync(path, path.replace(/\.txt$/, `.done-${Date.now()}.txt`)) // first: a crash below never re-runs it
  console.log(`[expired] importing ${links.length} link(s) from ${path}`)
  if (!links.length) return
  const added = await reportExpired(links)
  const plan = await planMarking(added)
  const summary = [
    `${EXPIRED_REACTION} ${plural(added.length, 'link')} reported as expired (from a file on the server)`,
    ...(links.length > added.length ? [`${links.length - added.length} already known`] : []),
    plan.messages
      ? `Marking ${plural(plan.messages, 'message')} in ${plural(plan.chats, 'chat')} and letting those users know…`
      : 'Nobody has these links in their chat with me yet.',
  ].join('\n')
  console.log(`[expired] ${summary.replace(/\n/g, ' · ')}`)
  if (env.OWNER_USER_ID) {
    await telegram
      .sendMessage(env.OWNER_USER_ID, summary, { reply_markup: okKeyboard })
      .catch((err) => console.error('[expired] summary to owner failed:', err))
  }
  void markEverywhere(telegram, added, true, true).catch((err) =>
    console.error('[expired] mark failed:', err)
  )
}
