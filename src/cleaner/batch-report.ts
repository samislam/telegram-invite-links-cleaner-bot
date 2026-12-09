/** Status/result texts for a cleaned batch (pure — covered by batch-report.spec.ts). */

export interface BatchStats {
  /** All link occurrences in the batch (incl. repeats). */
  found: number
  /** Links not seen before in this chat. */
  fresh: number
  /** Links that could not be posted. */
  failed?: number
  /** Link occurrences of the batch the owner reported as expired — not sent at all. */
  expired?: number
}

export const BATCH_OK = 'batch:ok'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

const countLines = ({ found, fresh, expired = 0 }: BatchStats) => [
  plural(found - fresh - expired, 'duplicate'),
  `${fresh} new`,
  ...(expired > 0 ? [`${expired} known expired — not sent`] : []),
]

export const processingText = () => '⏳ Processing...'

export const foundText = (stats: BatchStats) =>
  [
    `Found ${plural(stats.found, 'link')}`,
    ...countLines(stats),
    ...(stats.fresh > 0 ? ['', 'Sending now the cleaned links...'] : []),
  ].join('\n')

export const resultText = (stats: BatchStats) => {
  const failed = stats.failed ?? 0
  const head = failed
    ? `⚠️ Processed ${plural(stats.found, 'link')}`
    : `✅ Successfully processed ${plural(stats.found, 'link')}`
  return [head, ...countLines(stats), ...(failed ? [`${failed} failed to send`] : [])].join('\n')
}

export const okKeyboard = {
  inline_keyboard: [[{ text: 'OK', callback_data: BATCH_OK }]],
}
