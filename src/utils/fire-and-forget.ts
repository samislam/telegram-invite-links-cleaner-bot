/**
 * Run a Telegram call without making the update handler wait for it. Handlers must return fast:
 * Telegraf's polling waits for every handler in a batch, and during a flood wait a queued call
 * can take minutes.
 */
export const fireAndForget = (promise: Promise<unknown>, label: string) => {
  promise.catch((err) => console.error(`[${label}] ${String(err)}`))
}
