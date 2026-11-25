/**
 * Ignore a repeated command from the same chat within a short window — spamming /id or /start
 * gets one reply, not one per message.
 */
const COOLDOWN_MS = 5_000
const last = new Map<string, number>()

export const onCooldown = (chatId: number, command: string) => {
  const key = `${chatId}:${command}`
  const now = Date.now()
  for (const [k, at] of last) if (now - at > COOLDOWN_MS) last.delete(k)
  if (last.has(key)) return true
  last.set(key, now)
  return false
}
