import { Worker } from 'node:worker_threads'
import {
  isInteger,
  isObject,
  isString,
  type JsonObject,
  reader,
  type Untyped,
} from '@ted/protocol/parse'
import type { Blanking, BlankOptions } from './blank-replaced.ts'
import type { Compaction, CompactOptions } from './compact.ts'
import type { DropOptions, OutputDrop } from './drop-output.ts'
import type { StoreCheck } from './files.ts'
import type { ChangesetTrim, TrimOptions } from './trim-changesets.ts'

const read = reader()

type Hooks = Pick<CompactOptions, 'onProgress' | 'beforeVerify'> & Pick<DropOptions, 'backUp'>

const failed = (error: Error | string) => ({
  kind: 'failed' as const,
  reason: error instanceof Error ? error.message : error,
})

// node:sqlite calls block their thread for as long as the disk takes, so the work that runs
// on the store's files before LiveStore opens them runs in a worker thread. The worker asks
// this thread to run a hook (the backup, a test's beforeVerify) and waits for the reply.
function runInWorker(job: JsonObject, hooks: Hooks = {}): Promise<JsonObject> {
  const names = (['backUp', 'beforeVerify'] as const).filter((name) => hooks[name])
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./closed-store-worker.ts', import.meta.url), {
      workerData: { ...job, hooks: names },
    })
    let settled = false
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      finish()
    }
    const running = new Set<Promise<void>>()
    let progressError: Error | undefined
    // A hook such as the backup may still be copying the store when the worker dies, so
    // the job fails only once every running hook has finished.
    const fail = (error: Error) =>
      settle(() => void Promise.allSettled(running).then(() => reject(error)))
    const answer = (id: number, run: () => Promise<void>) => {
      const call = (async () => {
        try {
          await run()
          if (!settled) worker.postMessage({ id })
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error)
          if (!settled) worker.postMessage({ id, error: text })
        }
      })()
      running.add(call)
      void call.finally(() => running.delete(call))
    }
    worker.on('message', (message: Untyped) => {
      if (settled) return
      if (!isObject(message)) {
        fail(new Error('the store worker sent an unreadable message'))
        return
      }
      if (isObject(message.progress)) {
        const { done, total } = message.progress
        if (progressError || !isInteger(done) || !isInteger(total)) return
        try {
          hooks.onProgress?.({ done, total })
        } catch (error) {
          progressError = error instanceof Error ? error : new Error(String(error))
        }
        return
      }
      if (isString(message.call) && isInteger(message.id)) {
        const { id } = message
        const { backUp } = hooks
        if (message.call === 'progressSettled') {
          answer(id, async () => {
            if (progressError) throw progressError
          })
        } else if (message.call === 'backUp' && backUp) {
          answer(id, async () => {
            await backUp()
          })
        } else if (
          message.call === 'beforeVerify' &&
          hooks.beforeVerify &&
          isString(message.copy)
        ) {
          const { beforeVerify } = hooks
          const copy = message.copy
          answer(id, async () => {
            await beforeVerify(copy)
          })
        } else worker.postMessage({ id, error: `no hook named ${message.call}` })
        return
      }
      const { result } = message
      if (isObject(result)) settle(() => resolve(result))
      else if (isString(message.error)) fail(new Error(message.error))
      else fail(new Error('the store worker sent an unreadable result'))
    })
    worker.once('error', fail)
    worker.once('exit', (code) =>
      fail(new Error(`the store worker stopped with exit code ${code}`)),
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
    return failed(`the store worker sent an unknown trim result: ${kind}`)
  } catch (error) {
    return failed(error instanceof Error ? error : String(error))
  }
}

const countIn = async (job: string, directory: string) =>
  read.integer(await runInWorker({ job, directory }), 'count')

export const eventCountInWorker = (directory: string) => countIn('count-events', directory)
export const replacedTextCountInWorker = (directory: string) =>
  countIn('replaced-text-count', directory)
export const supersededOutputCountInWorker = (directory: string) =>
  countIn('superseded-output-count', directory)

export async function hasOutputToCompactInWorker(directory: string): Promise<boolean> {
  return read.boolean(await runInWorker({ job: 'has-output-to-compact', directory }), 'found')
}

function rewriteResult(
  result: JsonObject,
  done: string,
): { kind: 'failed'; reason: string } | undefined {
  const kind = read.string(result, 'kind')
  if (kind === 'failed') return failed(read.string(result, 'reason'))
  if (kind === done) return undefined
  return failed(`the store worker sent an unknown result: ${kind}`)
}

export async function compactOutputEventsInWorker(
  directory: string,
  options: CompactOptions = {},
): Promise<Compaction> {
  try {
    const result = await runInWorker({ job: 'compact', directory }, options)
    return (
      rewriteResult(result, 'compacted') ?? {
        kind: 'compacted',
        rewritten: read.integer(result, 'rewritten'),
        bytesBefore: read.number(result, 'bytesBefore'),
        bytesAfter: read.number(result, 'bytesAfter'),
      }
    )
  } catch (error) {
    return failed(error instanceof Error ? error : String(error))
  }
}

export async function blankReplacedTextInWorker(
  directory: string,
  options: BlankOptions = {},
): Promise<Blanking> {
  try {
    const result = await runInWorker({ job: 'blank', directory }, options)
    return (
      rewriteResult(result, 'blanked') ?? {
        kind: 'blanked',
        blanked: read.integer(result, 'blanked'),
        bytesBefore: read.number(result, 'bytesBefore'),
        bytesAfter: read.number(result, 'bytesAfter'),
      }
    )
  } catch (error) {
    return failed(error instanceof Error ? error : String(error))
  }
}

export async function dropSupersededOutputInWorker(
  directory: string,
  options: DropOptions = {},
): Promise<OutputDrop> {
  try {
    const result = await runInWorker(
      {
        job: 'drop',
        directory,
        ...(options.atLeast !== undefined && { atLeast: options.atLeast }),
      },
      options,
    )
    if (read.string(result, 'kind') === 'nothing') return { kind: 'nothing' }
    return (
      rewriteResult(result, 'dropped') ?? {
        kind: 'dropped',
        dropped: read.integer(result, 'dropped'),
        events: read.integer(result, 'events'),
        bytesBefore: read.number(result, 'bytesBefore'),
        bytesAfter: read.number(result, 'bytesAfter'),
      }
    )
  } catch (error) {
    return failed(error instanceof Error ? error : String(error))
  }
}
