import { Worker } from 'node:worker_threads'
import { isObject, isString, type JsonObject, reader, type Untyped } from '@ted/protocol/parse'
import type { StoreCheck } from './files.ts'
import type { ChangesetTrim, TrimOptions } from './trim-changesets.ts'

const read = reader()

// node:sqlite calls block their thread for as long as the disk takes, so the checks and
// the changeset trim that run before LiveStore opens the files run in a worker thread.
function runInWorker(job: JsonObject): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./closed-store-worker.ts', import.meta.url), {
      workerData: job,
    })
    let settled = false
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      finish()
    }
    worker.once('message', (message: Untyped) =>
      settle(() => {
        if (isObject(message) && isObject(message.result)) resolve(message.result)
        else if (isObject(message) && isString(message.error)) reject(new Error(message.error))
        else reject(new Error('the store worker sent an unreadable result'))
      }),
    )
    worker.once('error', (error) => settle(() => reject(error)))
    worker.once('exit', (code) =>
      settle(() => reject(new Error(`the store worker stopped with exit code ${code}`))),
    )
  })
}

export async function checkStoreInWorker(directory: string): Promise<StoreCheck> {
  const result = await runInWorker({ job: 'check', directory })
  const kind = read.string(result, 'kind')
  if (kind === 'empty' || kind === 'current') return { kind }
  if (kind === 'rebuild') return { kind, events: read.integer(result, 'events') }
  if (kind === 'newer') {
    return { kind, unknownEvents: read.list(result, 'unknownEvents').filter(isString) }
  }
  throw new Error(`the store worker sent an unknown check result: ${kind}`)
}

export async function trimChangesetsInWorker(
  directory: string,
  options: TrimOptions = {},
): Promise<ChangesetTrim> {
  try {
    const result = await runInWorker({
      job: 'trim',
      directory,
      ...(options.atLeastBytes !== undefined && { atLeastBytes: options.atLeastBytes }),
    })
    const kind = read.string(result, 'kind')
    if (kind === 'nothing') return { kind, tableBytes: read.number(result, 'tableBytes') }
    if (kind === 'failed') return { kind, reason: read.string(result, 'reason') }
    if (kind === 'trimmed') {
      return {
        kind,
        rows: read.integer(result, 'rows'),
        tableBytes: read.number(result, 'tableBytes'),
        bytesBefore: read.number(result, 'bytesBefore'),
        bytesAfter: read.number(result, 'bytesAfter'),
        ms: read.number(result, 'ms'),
      }
    }
    return { kind: 'failed', reason: `the store worker sent an unknown trim result: ${kind}` }
  } catch (error) {
    return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}
