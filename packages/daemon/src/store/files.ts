import { lstat, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  isNumber,
  isObject,
  isOneOf,
  isString,
  type JsonObject,
  type Untyped,
} from '@ted/protocol/parse'
import { events, schema } from './schema.ts'

export const storeId = 'ted'
export const storeFolder = storeId
const metaFile = 'ted-store.json'
const eventlogPattern = /^eventlog@(\d+)\.db$/
const statePrefix = `state${schema.state.sqlite.hash}@`

export interface OutputCompaction {
  state: 'done' | 'failed'
  by: string
  at: string
  rewritten?: number
  bytesBefore?: number
  bytesAfter?: number
  reason?: string
}

export interface OutputDropMark {
  state: 'done' | 'failed'
  by: string
  at: string
  dropped?: number
  reason?: string
}

export interface ReplacedTextMark {
  state: 'done' | 'failed'
  by: string
  at: string
  blanked?: number
  bytesBefore?: number
  bytesAfter?: number
  reason?: string
}

export interface StoreMarks {
  outputCompaction: OutputCompaction
  outputDrop: OutputDropMark
  replacedText: ReplacedTextMark
}

export type MarkKey = keyof StoreMarks

export interface StoreMeta extends Partial<StoreMarks> {
  lastOpenedBy: string
  lastOpenedAt: string
}

export type StoreCheck =
  | { kind: 'empty' }
  | { kind: 'current' }
  | { kind: 'rebuild'; events: number }
  | { kind: 'newer'; unknownEvents: string[] }

const knownEvents = new Set<string>(Object.values(events).map((event) => event.name))

async function filesIn(directory: string): Promise<string[]> {
  return readdir(path.join(directory, storeFolder)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
}

export async function eventlogFile(directory: string): Promise<string | undefined> {
  const newest = (await filesIn(directory))
    .map((file) => ({ file, format: Number(eventlogPattern.exec(file)?.[1] ?? Number.NaN) }))
    .filter(({ format }) => !Number.isNaN(format))
    .sort((a, b) => b.format - a.format)[0]
  return newest && path.join(directory, storeFolder, newest.file)
}

function readOnly<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function stateIsComplete(file: string): boolean {
  try {
    return readOnly(
      file,
      (db) => db.prepare('SELECT id FROM __livestore_rebuild WHERE id = 1').get() !== undefined,
    )
  } catch {
    return false
  }
}

// A journal left by a killed writer makes every read-only open fail with
// “attempt to write a readonly database”; a read-write open rolls it back first.
async function rollBackInterruptedWrites(directory: string): Promise<void> {
  const files = await filesIn(directory)
  for (const file of files) {
    if (!file.endsWith('.db') || !files.includes(`${file}-journal`)) continue
    const db = new DatabaseSync(path.join(directory, storeFolder, file))
    try {
      db.prepare('SELECT COUNT(*) FROM sqlite_master').get()
    } finally {
      db.close()
    }
  }
}

export async function checkStore(directory: string): Promise<StoreCheck> {
  await rollBackInterruptedWrites(directory)
  const eventlog = await eventlogFile(directory)
  if (!eventlog) return { kind: 'empty' }
  const { names, count } = readOnly(eventlog, (db) => ({
    names: db.prepare('SELECT DISTINCT name FROM eventlog').all() as { name: string }[],
    count: (db.prepare('SELECT COUNT(*) AS count FROM eventlog').get() as { count: number }).count,
  }))
  const unknownEvents = names.map((row) => row.name).filter((name) => !knownEvents.has(name))
  if (unknownEvents.length > 0) return { kind: 'newer', unknownEvents }
  const state = await stateFile(directory)
  if (count > 0 && (!state || !stateIsComplete(state))) {
    return { kind: 'rebuild', events: count }
  }
  return { kind: 'current' }
}

export async function stateFile(directory: string): Promise<string | undefined> {
  const state = (await filesIn(directory)).find(
    (file) => file.startsWith(statePrefix) && file.endsWith('.db'),
  )
  return state && path.join(directory, storeFolder, state)
}

export async function eventCount(directory: string): Promise<number> {
  const eventlog = await eventlogFile(directory)
  if (!eventlog) return 0
  return readOnly(
    eventlog,
    (db) => (db.prepare('SELECT COUNT(*) AS count FROM eventlog').get() as { count: number }).count,
  )
}

export async function storeFileSizes(
  directory: string,
): Promise<{ eventLogBytes: number; stateBytes: number }> {
  const sizes = { eventLogBytes: 0, stateBytes: 0 }
  for (const file of await filesIn(directory)) {
    const kind = file.startsWith('eventlog@')
      ? 'eventLogBytes'
      : file.startsWith(statePrefix)
        ? 'stateBytes'
        : undefined
    if (!kind) continue
    const entry = await lstat(path.join(directory, storeFolder, file)).catch(() => undefined)
    if (entry?.isFile()) sizes[kind] += entry.size
  }
  return sizes
}

export async function removeStaleStateFiles(directory: string): Promise<void> {
  for (const file of await filesIn(directory)) {
    if (file.startsWith('state') && !file.startsWith(statePrefix)) {
      await rm(path.join(directory, storeFolder, file), { force: true })
    }
  }
}

async function readMetaFile(directory: string): Promise<Record<string, unknown>> {
  try {
    const meta: unknown = JSON.parse(await readFile(path.join(directory, metaFile), 'utf8'))
    return typeof meta === 'object' && meta !== null && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

async function writeMetaFile(directory: string, meta: Record<string, unknown>): Promise<void> {
  const file = path.join(directory, metaFile)
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(meta, null, 2), { mode: 0o600 })
  await rename(tmp, file)
}

type MarkBase = Pick<StoreMarks[MarkKey], 'state' | 'by' | 'at' | 'reason'>

type MarkParsers = { [K in MarkKey]: (mark: JsonObject, base: MarkBase) => StoreMarks[K] }

const markParsers: MarkParsers = {
  outputCompaction: (mark, base) => ({
    ...base,
    ...(isNumber(mark.rewritten) && { rewritten: mark.rewritten }),
    ...(isNumber(mark.bytesBefore) && { bytesBefore: mark.bytesBefore }),
    ...(isNumber(mark.bytesAfter) && { bytesAfter: mark.bytesAfter }),
  }),
  outputDrop: (mark, base) => ({
    ...base,
    ...(isNumber(mark.dropped) && { dropped: mark.dropped }),
  }),
  replacedText: (mark, base) => ({
    ...base,
    ...(isNumber(mark.blanked) && { blanked: mark.blanked }),
    ...(isNumber(mark.bytesBefore) && { bytesBefore: mark.bytesBefore }),
    ...(isNumber(mark.bytesAfter) && { bytesAfter: mark.bytesAfter }),
  }),
}

function markIn<K extends MarkKey>(meta: Untyped, key: K): StoreMarks[K] | undefined {
  if (!isObject(meta)) return undefined
  const mark = meta[key]
  if (!isObject(mark) || !isOneOf(mark.state, ['done', 'failed']) || !isString(mark.by)) {
    return undefined
  }
  const parse: (mark: JsonObject, base: MarkBase) => StoreMarks[K] = markParsers[key]
  return parse(mark, {
    state: mark.state,
    by: mark.by,
    at: isString(mark.at) ? mark.at : '',
    ...(isString(mark.reason) && { reason: mark.reason }),
  })
}

export async function readStoreMeta(directory: string): Promise<StoreMeta | undefined> {
  const meta = await readMetaFile(directory)
  if (typeof meta.lastOpenedBy !== 'string') return undefined
  const outputCompaction = markIn(meta, 'outputCompaction')
  return {
    lastOpenedBy: meta.lastOpenedBy,
    lastOpenedAt: typeof meta.lastOpenedAt === 'string' ? meta.lastOpenedAt : '',
    ...(outputCompaction && { outputCompaction }),
  }
}

export async function writeStoreMeta(directory: string, meta: StoreMeta): Promise<void> {
  await writeMetaFile(directory, { ...(await readMetaFile(directory)), ...meta })
}

export async function readMark<K extends MarkKey>(
  directory: string,
  key: K,
): Promise<StoreMarks[K] | undefined> {
  return markIn(await readMetaFile(directory), key)
}

export async function writeMark<K extends MarkKey>(
  directory: string,
  key: K,
  mark: StoreMarks[K],
): Promise<void> {
  await writeMetaFile(directory, { ...(await readMetaFile(directory)), [key]: mark })
}
