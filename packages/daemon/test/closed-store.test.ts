import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

test('a progress listener that throws fails the compaction instead of escaping, and the event log stays', async () => {
  const rows = async () => {
    const db = new DatabaseSync(`${await eventlogFile(dir)}`, { readOnly: true })
    try {
      return db.prepare('SELECT * FROM eventlog ORDER BY seqNumGlobal').all()
    } finally {
      db.close()
    }
  }
  const db = new DatabaseSync(`${await eventlogFile(dir)}`)
  db.exec(`INSERT INTO eventlog
    SELECT seqNumGlobal + 1, 0, 0, seqNumGlobal, 0, 0, 'v2.RunOutputRead',
      '{"runId":"r","toOffset":10,"entries":[{"offset":0,"line":"old output","at":"2026-11-01T00:00:00.000Z"}]}',
      clientId, sessionId, schemaHash, syncMetadataJson
    FROM eventlog ORDER BY seqNumGlobal DESC LIMIT 1`)
  db.close()
  expect(await hasOutputToCompactInWorker(dir)).toBe(true)
  const before = await rows()
  const compaction = await compactOutputEventsInWorker(dir, {
    onProgress: () => {
      throw new Error('status listener broke')
    },
  })
  expect(compaction).toEqual({ kind: 'failed', reason: 'status listener broke' })
  expect(await rows()).toEqual(before)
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
