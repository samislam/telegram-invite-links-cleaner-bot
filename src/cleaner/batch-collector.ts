/**
 * Groups a chat's messages into batches. Telegram delivers 20 forwarded messages as 20 separate
 * updates; messages arriving within `idleMs` of each other form one batch (capped at
 * `maxWaitMs` from the first message). Batches of the same chat run strictly one after another,
 * so two batches never interleave their output in the chat.
 */
export interface BatchCollectorOptions<T> {
  idleMs: number
  maxWaitMs: number
  run: (chatId: number, items: T[]) => Promise<void>
}

interface Session<T> {
  items: T[]
  firstAt?: number
  timer?: ReturnType<typeof setTimeout>
  chain: Promise<void>
}

export class BatchCollector<T> {
  private readonly sessions = new Map<number, Session<T>>()

  constructor(private readonly opts: BatchCollectorOptions<T>) {}

  add(chatId: number, item: T) {
    let s = this.sessions.get(chatId)
    if (!s) this.sessions.set(chatId, (s = { items: [], chain: Promise.resolve() }))
    s.items.push(item)
    const now = Date.now()
    s.firstAt ??= now
    if (s.timer) clearTimeout(s.timer)
    const delay = Math.min(this.opts.idleMs, s.firstAt + this.opts.maxWaitMs - now)
    s.timer = setTimeout(() => this.close(chatId), Math.max(0, delay))
  }

  /** Number of chats with an open (not yet closed) batch or a running one. */
  get activeChats() {
    return this.sessions.size
  }

  private close(chatId: number) {
    const s = this.sessions.get(chatId)
    if (!s) return
    const items = s.items
    s.items = []
    s.firstAt = undefined
    s.timer = undefined
    const chain = s.chain
      .then(() => this.opts.run(chatId, items))
      .catch((err) => console.error(`[batch] chat ${chatId} failed:`, err))
      .then(() => {
        // forget the chat once nothing is open or queued behind this batch
        if (s.chain === chain && !s.items.length && !s.timer) this.sessions.delete(chatId)
      })
    s.chain = chain
  }
}
