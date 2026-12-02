import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, expectTypeOf, test } from 'vitest'
import {
  blankReplacedTextInWorker,
  compactOutputEventsInWorker,
  dropSupersededOutputInWorker,
  eventCountInWorker,
  hasOutputToCompactInWorker,
  replacedTextCountInWorker,
  supersededOutputCountInWorker,
} from '../src/store/closed-store.ts'
import type { StoreContext } from '../src/store/context.ts'
import { eventCount, eventlogFile } from '../src/store/files.ts'
import { openStore } from '../src/store/open.ts'

expectTypeOf<StoreContext>().toHaveProperty('store')

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ted-closed-store-'))
  const store = await openStore({ directory: dir })
  for (let i = 0; i < 3; i++) await store.createTask({ title: `Task ${i}`, description: 'x' })
  await store.close()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test('the worker counts what the migrations would change, as the in-thread functions do', async () => {
  const events = await eventCount(dir)
  expect(events).toBeGreaterThan(0)
  expect(await eventCountInWorker(dir)).toBe(events)
  expect(await hasOutputToCompactInWorker(dir)).toBe(false)
  expect(await replacedTextCountInWorker(dir)).toBe(0)
  expect(await supersededOutputCountInWorker(dir)).toBe(0)
})

test('compaction and blanking in the worker report progress and run beforeVerify on this thread', async () => {
  const progress: { done: number; total: number }[] = []
  const copies: string[] = []
  const compaction = await compactOutputEventsInWorker(dir, {
    onProgress: (next) => progress.push(next),
    beforeVerify: (copy) => {
      copies.push(copy)
    },
  })
  expect(compaction).toMatchObject({ kind: 'compacted', rewritten: 0 })
  const events = await eventCount(dir)
  expect(progress.at(-1)).toEqual({ done: events, total: events })
  expect(copies).toEqual([`${await eventlogFile(dir)}.compacting`])

  const blanking = await blankReplacedTextInWorker(dir, {
    beforeVerify: () => {
      throw new Error('tampered')
    },
  })
  expect(blanking).toEqual({ kind: 'failed', reason: 'tampered' })
})

test('the output drop takes its backup on this thread, and a failed backup leaves the event log', async () => {
  const eventlog = await eventlogFile(dir)
  const failed = await dropSupersededOutputInWorker(dir, {
    atLeast: 0,
    backUp: async () => {
      throw new Error('no room for the backup')
    },
  })
  expect(failed).toEqual({ kind: 'failed', reason: 'no room for the backup' })
  await access(`${eventlog}`)
  expect(await eventCount(dir)).toBeGreaterThan(0)

  let backups = 0
  const dropped = await dropSupersededOutputInWorker(dir, {
    atLeast: 0,
    backUp: async () => {
      backups++
    },
  })
  expect(backups).toBe(1)
  expect(dropped).toMatchObject({ kind: 'dropped', dropped: 0 })
})
