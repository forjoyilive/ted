import { redactSecrets } from '../redact.ts'
import { plural } from '../text.ts'
import { runClosedStoreJob } from './closed-store.ts'
import type { CompactOptions } from './compact.ts'
import type { DropOptions } from './drop-output.ts'
import { readMark, type StoreMarks, storeFileSizes, writeMark } from './files.ts'
import { type TrimOptions, trimChangesetsAtBytes } from './trim-changesets.ts'

export interface Progress {
  done: number
  total: number
}

export interface PreUpdateBackup {
  alreadyTaken(): Promise<boolean>
  take(): Promise<void>
}

export interface PrepareOptions {
  version: string
  now: () => Date
  backUp?: PreUpdateBackup
  onStep: (progress: Progress, startedAt: number) => void
  onProgress: (progress: Progress, startedAt: number) => void
  compaction?: Pick<CompactOptions, 'beforeVerify'>
  outputDrop?: DropOptions
  changesetTrim?: TrimOptions
}

export type Prepared =
  | { kind: 'newer'; unknownEvents: string[] }
  | { kind: 'backup-failed'; reason: string }
  | {
      kind: 'ready'
      check: 'empty' | 'current' | 'rebuild'
      rebuilds: boolean
      progress: Progress
      startedAt: number
    }

type Rewritten =
  | { kind: 'failed'; reason: string }
  | { kind: 'done'; count: number; bytesBefore: number; bytesAfter: number }

type Outcome =
  | { state: 'done'; count: number; bytes?: { bytesBefore: number; bytesAfter: number } }
  | { state: 'failed'; reason: string }

interface Rewrite {
  checking: string
  failing: string
  read(): Promise<{ state: 'done' | 'failed'; by: string } | undefined>
  owed(): Promise<boolean>
  run(onProgress: (progress: Progress) => void): Promise<Rewritten>
  done(result: { count: number; bytesBefore: number; bytesAfter: number }, ms: number): string
  mark(outcome: Outcome): Promise<void>
}

export function freshMarks(version: string, at: string): StoreMarks {
  return {
    outputCompaction: { state: 'done', by: version, at, rewritten: 0 },
    outputDrop: { state: 'done', by: version, at, dropped: 0 },
    replacedText: { state: 'done', by: version, at, blanked: 0 },
  }
}

export async function prepareStore(directory: string, options: PrepareOptions): Promise<Prepared> {
  const { backUp } = options
  const check = await runClosedStoreJob(directory, 'check')
  if (check.kind === 'newer') return check

  const rebuilding = check.kind === 'rebuild'
  let progress = { done: 0, total: rebuilding ? check.events : 0 }
  let backedUp = false
  if (rebuilding && backUp && !(await backUp.alreadyTaken())) {
    try {
      await backUp.take()
      backedUp = true
    } catch (error) {
      return {
        kind: 'backup-failed',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }
  if (backUp && check.kind !== 'empty') {
    for (const step of rewrites(directory, options)) {
      try {
        backedUp = await rewriteOnce(directory, step, backUp, backedUp, options)
      } catch (error) {
        console.error(redactSecrets(`checking the event log for ${step.checking} failed: ${error}`))
      }
    }
  }

  const startedAt = Date.now()
  if (rebuilding) options.onStep(progress, startedAt)
  let rebuilds = rebuilding
  if (backUp) {
    const dropOnce = check.kind === 'current' && (await owesOutputDrop(directory, options))
    if (dropOnce) {
      options.onStep(
        { done: 0, total: await runClosedStoreJob(directory, 'count-events') },
        startedAt,
      )
    }
    if (rebuilding || dropOnce) {
      const events = await dropOutput(directory, backedUp ? undefined : backUp, options)
      if (events !== undefined) {
        rebuilds = true
        progress = { done: 0, total: events }
        options.onStep(progress, startedAt)
      }
    }
  }

  if (check.kind === 'current' && !rebuilds) {
    await trimStateChangesets(directory, options.changesetTrim)
  }
  return { kind: 'ready', check: check.kind, rebuilds, progress, startedAt }
}

// A rebuild writes a changeset row for every event, and LiveStore keeps the state
// database in memory, so the store is closed, trimmed and opened again before services start.
export async function rebuiltStateNeedsTrim(
  directory: string,
  options: TrimOptions = {},
): Promise<boolean> {
  const { stateBytes } = await storeFileSizes(directory)
  return stateBytes >= (options.atLeastBytes ?? trimChangesetsAtBytes)
}

export async function trimStateChangesets(
  directory: string,
  options: TrimOptions = {},
): Promise<void> {
  const trim = await runClosedStoreJob(directory, 'trim', options)
  if (trim.kind === 'failed') {
    console.error(
      redactSecrets(
        `emptying LiveStore’s changeset table failed, so the state stays as it is: ${trim.reason}`,
      ),
    )
  } else if (trim.kind === 'trimmed') {
    console.log(
      `emptied LiveStore’s changeset table: ${plural(trim.rows, 'row')} (${trim.tableBytes} bytes) deleted, state database ${trim.bytesBefore} bytes before, ${trim.bytesAfter} after, in ${trim.ms} ms`,
    )
  }
}

function rewrites(directory: string, options: PrepareOptions): Rewrite[] {
  const { version, now } = options
  const stamp = () => ({ by: version, at: now().toISOString() })
  return [
    {
      checking: 'old Run output',
      failing: 'compacting the event log failed',
      read: () => readMark(directory, 'outputCompaction'),
      owed: () => runClosedStoreJob(directory, 'has-output-to-compact'),
      async run(onProgress) {
        const result = await runClosedStoreJob(directory, 'compact', {
          ...options.compaction,
          onProgress,
        })
        return result.kind === 'failed'
          ? result
          : { ...result, kind: 'done', count: result.rewritten }
      },
      done: ({ count, bytesBefore, bytesAfter }) =>
        `compacted the event log: ${plural(count, 'old Run output event')} rewritten, ${bytesBefore} bytes before, ${bytesAfter} after`,
      mark: (outcome) =>
        writeMark(
          directory,
          'outputCompaction',
          outcome.state === 'failed'
            ? { state: 'failed', ...stamp(), reason: outcome.reason }
            : { state: 'done', ...stamp(), rewritten: outcome.count, ...outcome.bytes },
        ),
    },
    {
      checking: 'replaced text',
      failing: 'blanking replaced text in the event log failed',
      read: () => readMark(directory, 'replacedText'),
      owed: async () => (await runClosedStoreJob(directory, 'replaced-text-count')) > 0,
      async run() {
        const result = await runClosedStoreJob(directory, 'blank')
        return result.kind === 'failed'
          ? result
          : { ...result, kind: 'done', count: result.blanked }
      },
      done: ({ count, bytesBefore, bytesAfter }, ms) =>
        `blanked replaced text in ${plural(count, 'old event')}: ${bytesBefore} bytes before, ${bytesAfter} after, in ${ms} ms`,
      mark: (outcome) =>
        writeMark(
          directory,
          'replacedText',
          outcome.state === 'failed'
            ? { state: 'failed', ...stamp(), reason: outcome.reason }
            : { state: 'done', ...stamp(), blanked: outcome.count, ...outcome.bytes },
        ),
    },
  ]
}

async function rewriteOnce(
  directory: string,
  step: Rewrite,
  backUp: PreUpdateBackup,
  backedUp: boolean,
  options: PrepareOptions,
): Promise<boolean> {
  const mark = await step.read()
  if (mark && (mark.state === 'done' || mark.by === options.version)) return backedUp
  if (!(await step.owed())) {
    await step.mark({ state: 'done', count: 0 })
    return backedUp
  }
  const startedAt = Date.now()
  options.onStep({ done: 0, total: await runClosedStoreJob(directory, 'count-events') }, startedAt)
  if (!(await backUpOnce(backUp, backedUp))) return false
  const result = await step.run((next) => options.onProgress(next, startedAt))
  if (result.kind === 'failed') {
    const reason = redactSecrets(result.reason)
    console.error(`${step.failing}, so it stays as it is: ${reason}`)
    await step.mark({ state: 'failed', reason })
    return true
  }
  const { count, bytesBefore, bytesAfter } = result
  console.log(step.done(result, Date.now() - startedAt))
  await step.mark({ state: 'done', count, bytes: { bytesBefore, bytesAfter } })
  return true
}

async function backUpOnce(backUp: PreUpdateBackup, backedUp: boolean): Promise<boolean> {
  if (backedUp) return true
  try {
    await backUp.take()
    return true
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.error(
      redactSecrets(`couldn’t copy the data, so the event log stays as it is: ${reason}`),
    )
    return false
  }
}

// Once per home, a store that needs no rebuild still gets its replaced Run output
// events dropped, which makes it rebuild.
async function owesOutputDrop(directory: string, options: PrepareOptions): Promise<boolean> {
  const { version, now } = options
  const mark = await readMark(directory, 'outputDrop')
  if (mark && (mark.state === 'done' || mark.by === version)) return false
  let count: number
  try {
    count = await runClosedStoreJob(directory, 'superseded-output-count')
  } catch (error) {
    console.error(redactSecrets(`counting replaced Run output events failed: ${error}`))
    return false
  }
  if (count >= (options.outputDrop?.atLeast ?? 1000)) return true
  await writeMark(directory, 'outputDrop', {
    state: 'done',
    by: version,
    at: now().toISOString(),
    dropped: 0,
  })
  return false
}

async function dropOutput(
  directory: string,
  backUp: PreUpdateBackup | undefined,
  options: PrepareOptions,
): Promise<number | undefined> {
  const { version, now } = options
  const dropped = await runClosedStoreJob(directory, 'drop', {
    ...options.outputDrop,
    ...(backUp && { backUp: () => backUp.take() }),
  })
  const at = now().toISOString()
  if (dropped.kind === 'failed') {
    const reason = redactSecrets(dropped.reason)
    console.error(
      `dropping replaced Run output events failed, so the event log stays as it is: ${reason}`,
    )
    await writeMark(directory, 'outputDrop', { state: 'failed', by: version, at, reason })
    return undefined
  }
  await writeMark(directory, 'outputDrop', {
    state: 'done',
    by: version,
    at,
    dropped: dropped.kind === 'dropped' ? dropped.dropped : 0,
  })
  if (dropped.kind !== 'dropped') return undefined
  console.log(
    `dropped ${plural(dropped.dropped, 'replaced Run output event')} from the event log: ${plural(dropped.events, 'event')} left, ${dropped.bytesBefore} bytes before, ${dropped.bytesAfter} after`,
  )
  return dropped.events
}
