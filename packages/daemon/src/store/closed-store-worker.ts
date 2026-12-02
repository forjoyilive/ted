import { parentPort, workerData } from 'node:worker_threads'
import { isInteger, isObject, isString, reader, type Untyped } from '@ted/protocol/parse'
import { checkStore, eventCount } from './files.ts'
import { trimChangesets } from './trim-changesets.ts'

const read = reader()
const job = read.object(workerData, 'workerData')
const directory = read.string(job, 'directory')
const hooks = new Set(job.hooks === undefined ? [] : read.list(job, 'hooks').filter(isString))

const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
let nextCall = 0

parentPort?.on('message', (message: Untyped) => {
  if (!isObject(message) || !isInteger(message.id)) return
  const call = pending.get(message.id)
  if (!call) return
  pending.delete(message.id)
  if (isString(message.error)) call.reject(new Error(message.error))
  else call.resolve()
})

function callMain(hook: string, copy?: string): Promise<void> {
  const id = nextCall++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    parentPort?.postMessage({ call: hook, id, ...(copy !== undefined && { copy }) })
  })
}

const verifyHook = hooks.has('beforeVerify')
  ? (copy: string) => callMain('beforeVerify', copy)
  : undefined
const beforeVerify = verifyHook ? { beforeVerify: verifyHook } : {}

async function run() {
  const name = read.string(job, 'job')
  if (name === 'check') return checkStore(directory)
  if (name === 'trim') {
    return trimChangesets(
      directory,
      job.atLeastBytes === undefined ? {} : { atLeastBytes: read.number(job, 'atLeastBytes') },
    )
  }
  if (name === 'count-events') return { count: await eventCount(directory) }
  if (name === 'has-output-to-compact') {
    const { hasOutputToCompact } = await import('./compact.ts')
    return { found: await hasOutputToCompact(directory) }
  }
  if (name === 'compact') {
    const { compactOutputEvents } = await import('./compact.ts')
    return compactOutputEvents(directory, {
      onProgress: (progress) => parentPort?.postMessage({ progress }),
      // The copy may replace the log only once the daemon's thread has handled every
      // progress message without an error.
      beforeVerify: async (copy) => {
        await callMain('progressSettled')
        await verifyHook?.(copy)
      },
    })
  }
  if (name === 'replaced-text-count') {
    const { replacedTextCount } = await import('./blank-replaced.ts')
    return { count: await replacedTextCount(directory) }
  }
  if (name === 'blank') {
    const { blankReplacedText } = await import('./blank-replaced.ts')
    return blankReplacedText(directory, beforeVerify)
  }
  if (name === 'superseded-output-count') {
    const { supersededOutputCount } = await import('./drop-output.ts')
    return { count: await supersededOutputCount(directory) }
  }
  if (name === 'drop') {
    const { dropSupersededOutput } = await import('./drop-output.ts')
    return dropSupersededOutput(directory, {
      ...beforeVerify,
      ...(job.atLeast !== undefined && { atLeast: read.integer(job, 'atLeast') }),
      ...(hooks.has('backUp') && { backUp: () => callMain('backUp') }),
    })
  }
  throw new Error(`the store worker has no job named ${name}`)
}

try {
  parentPort?.postMessage({ result: await run() })
} catch (error) {
  parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
} finally {
  parentPort?.removeAllListeners('message')
  parentPort?.unref()
}
