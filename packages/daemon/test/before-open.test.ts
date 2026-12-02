import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { type PrepareOptions, prepareStore } from '../src/store/before-open.ts'
import { eventlogFile, readMark } from '../src/store/files.ts'
import { openStore } from '../src/store/open.ts'

const version = '9.9.9'
const at = '2026-12-02T10:00:00.000Z'

let dir: string
let backups: number

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ted-before-open-'))
  const store = await openStore({ directory: dir })
  for (let i = 0; i < 3; i++) await store.createTask({ title: `Task ${i}`, description: 'x' })
  await store.close()
  backups = 0
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function options(overrides: Partial<PrepareOptions> = {}): PrepareOptions {
  return {
    version,
    now: () => new Date(at),
    backUp: {
      alreadyTaken: async () => false,
      take: async () => {
        backups++
      },
    },
    onStep: () => {},
    onProgress: () => {},
    ...overrides,
  }
}

async function addOldRunOutput(): Promise<void> {
  const db = new DatabaseSync(`${await eventlogFile(dir)}`)
  db.exec(`INSERT INTO eventlog
    SELECT seqNumGlobal + 1, 0, 0, seqNumGlobal, 0, 0, 'v2.RunOutputRead',
      '{"runId":"r","toOffset":10,"entries":[{"offset":0,"line":"old output","at":"2026-11-01T00:00:00.000Z"}]}',
      clientId, sessionId, schemaHash, syncMetadataJson
    FROM eventlog ORDER BY seqNumGlobal DESC LIMIT 1`)
  db.close()
}

async function rows() {
  const db = new DatabaseSync(`${await eventlogFile(dir)}`, { readOnly: true })
  try {
    return db.prepare('SELECT * FROM eventlog ORDER BY seqNumGlobal').all()
  } finally {
    db.close()
  }
}

test('when nothing is owed, every marker is done with zero and no backup is taken', async () => {
  const prepared = await prepareStore(dir, options())
  expect(prepared).toMatchObject({ kind: 'ready', check: 'current', rebuilds: false })
  expect(backups).toBe(0)
  expect(await readMark(dir, 'outputCompaction')).toEqual({
    state: 'done',
    by: version,
    at,
    rewritten: 0,
  })
  expect(await readMark(dir, 'replacedText')).toEqual({
    state: 'done',
    by: version,
    at,
    blanked: 0,
  })
  expect(await readMark(dir, 'outputDrop')).toEqual({ state: 'done', by: version, at, dropped: 0 })
})

test('work owed in more than one rewrite takes one backup', async () => {
  await addOldRunOutput()
  await addOldRunOutput()
  const prepared = await prepareStore(dir, options({ outputDrop: { atLeast: 0 } }))
  expect(prepared).toMatchObject({ kind: 'ready', check: 'current', rebuilds: true })
  expect(backups).toBe(1)
  expect(await readMark(dir, 'outputCompaction')).toMatchObject({
    state: 'done',
    by: version,
    rewritten: 2,
  })
  expect(await readMark(dir, 'outputDrop')).toMatchObject({
    state: 'done',
    by: version,
    dropped: 1,
  })
})

test('a failed backup leaves the event log and the rewrite’s marker as they were', async () => {
  await addOldRunOutput()
  const before = await rows()
  const prepared = await prepareStore(
    dir,
    options({
      backUp: {
        alreadyTaken: async () => false,
        take: async () => {
          throw new Error('no room for the backup')
        },
      },
    }),
  )
  expect(prepared).toMatchObject({ kind: 'ready', rebuilds: false })
  expect(await rows()).toEqual(before)
  expect(await readMark(dir, 'outputCompaction')).toBeUndefined()
})

test('a failed rewrite writes a failed marker for this version', async () => {
  await addOldRunOutput()
  const before = await rows()
  await prepareStore(
    dir,
    options({
      compaction: {
        beforeVerify: () => {
          throw new Error('tampered')
        },
      },
    }),
  )
  expect(backups).toBe(1)
  expect(await rows()).toEqual(before)
  expect(await readMark(dir, 'outputCompaction')).toEqual({
    state: 'failed',
    by: version,
    at,
    reason: 'tampered',
  })
})
