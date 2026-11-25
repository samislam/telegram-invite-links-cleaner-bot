import { describe, expect, test } from 'bun:test'
import { BatchCollector } from './batch-collector'

const setup = (idleMs = 30, maxWaitMs = 1000, runMs = 0) => {
  const runs: { chatId: number; items: number[]; startedAt: number; endedAt?: number }[] = []
  const collector = new BatchCollector<number>({
    idleMs,
    maxWaitMs,
    run: async (chatId, items) => {
      const run = { chatId, items, startedAt: Date.now() } as (typeof runs)[number]
      runs.push(run)
      if (runMs) await Bun.sleep(runMs)
      run.endedAt = Date.now()
    },
  })
  return { collector, runs }
}

describe('BatchCollector', () => {
  test('messages arriving close together form one batch', async () => {
    const { collector, runs } = setup()
    collector.add(1, 1)
    await Bun.sleep(10)
    collector.add(1, 2)
    await Bun.sleep(10)
    collector.add(1, 3)
    await Bun.sleep(60)
    expect(runs.map((r) => r.items)).toEqual([[1, 2, 3]])
  })

  test('a quiet gap starts a new batch', async () => {
    const { collector, runs } = setup()
    collector.add(1, 1)
    await Bun.sleep(60)
    collector.add(1, 2)
    await Bun.sleep(60)
    expect(runs.map((r) => r.items)).toEqual([[1], [2]])
  })

  test('chats are batched independently', async () => {
    const { collector, runs } = setup()
    collector.add(1, 1)
    collector.add(2, 9)
    collector.add(1, 2)
    await Bun.sleep(60)
    expect(runs.find((r) => r.chatId === 1)?.items).toEqual([1, 2])
    expect(runs.find((r) => r.chatId === 2)?.items).toEqual([9])
  })

  test('maxWait closes a batch even while messages keep coming', async () => {
    const { collector, runs } = setup(30, 80)
    for (let i = 0; i < 8; i++) {
      collector.add(1, i)
      await Bun.sleep(20)
    }
    await Bun.sleep(60)
    expect(runs.length).toBeGreaterThanOrEqual(2)
    expect(runs.flatMap((r) => r.items)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  test('batches of one chat never overlap', async () => {
    const { collector, runs } = setup(10, 1000, 50)
    collector.add(1, 1)
    await Bun.sleep(25) // first batch is now running (takes 50 ms)
    collector.add(1, 2)
    await Bun.sleep(150)
    expect(runs).toHaveLength(2)
    expect(runs[1]!.startedAt).toBeGreaterThanOrEqual(runs[0]!.endedAt!)
    expect(collector.activeChats).toBe(0)
  })
})
