/**
 * "🔔 You got a new link" — at most ONE notification on screen at a time.
 *
 * While one is showing (or being sent), further new links send nothing, no matter how many
 * people send them. It deletes itself after NOTIFY_TTL_SECONDS or when the owner taps Dismiss;
 * the next new link after that sends a fresh one. Its state is persisted, so a restart still
 * removes it on time instead of leaving it stranded.
 */
import type { Telegram } from 'telegraf'
import { env } from '../service/validate-env'
import { clearState, getState, setState } from '../db/bot-state.schema'
import { requestDelete } from '../telegram/batched-deleter'
import { ownerEnabled } from './is-owner'

export const NOTIF_DISMISS = 'notif:dismiss'
export const NOTIF_OPEN_LIST = 'notif:open'

const STATE_KEY = 'owner-new-link-notification'

interface NotificationState {
  messageId: number
  expiresAt: number
}

let active: NotificationState | null = null
let sending = false
let expiryTimer: ReturnType<typeof setTimeout> | null = null

export const notifyOwnerNewLink = (telegram: Telegram) => {
  if (!ownerEnabled() || sending) return
  if (active && active.expiresAt > Date.now()) return
  sending = true
  void (async () => {
    try {
      const msg = await telegram.sendMessage(env.OWNER_USER_ID, '🔔 You got a new link', {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '📥 Open list', callback_data: NOTIF_OPEN_LIST },
              { text: '✖️ Dismiss', callback_data: NOTIF_DISMISS },
            ],
          ],
        },
      })
      active = { messageId: msg.message_id, expiresAt: Date.now() + env.NOTIFY_TTL_SECONDS * 1000 }
      await setState(STATE_KEY, active)
      scheduleExpiry(telegram, active)
    } catch (err) {
      console.error(`[notify] could not notify owner: ${String(err)}`)
    } finally {
      sending = false
    }
  })()
}

const scheduleExpiry = (telegram: Telegram, state: NotificationState) => {
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = setTimeout(
    () => void dismissNotification(telegram, state.messageId),
    Math.max(0, state.expiresAt - Date.now())
  )
}

/** Remove the notification (auto-expiry, Dismiss button, or Open list). */
export const dismissNotification = async (telegram: Telegram, messageId?: number) => {
  const target = messageId ?? active?.messageId
  if (target === undefined) return
  if (active?.messageId === target) {
    active = null
    if (expiryTimer) clearTimeout(expiryTimer)
    expiryTimer = null
    await clearState(STATE_KEY).catch(() => {})
  }
  requestDelete(telegram, env.OWNER_USER_ID, target)
}

/** On startup: delete an expired notification left by the previous run, or re-arm its timer. */
export const restoreNotification = async (telegram: Telegram) => {
  const state = await getState<NotificationState>(STATE_KEY)
  if (!state) return
  active = state
  scheduleExpiry(telegram, state)
}
