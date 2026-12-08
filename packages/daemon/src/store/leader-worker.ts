import { MessagePort, parentPort } from 'node:worker_threads'
import { makeWorkerEffect } from '@livestore/adapter-node/worker'
import { isInteger, isObject, isString, parseJson, reader, type Untyped } from '@ted/protocol/parse'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { redactSecrets } from '../redact.ts'
import { eventCount } from './files.ts'
import { portRunnerLayer } from './port-runner.ts'
import { sendOpenProgress } from './progress.ts'
import { schema } from './schema.ts'
import { markEventsSynced } from './sync-head.ts'

if (!parentPort) throw new Error('leader-worker.ts must run in a worker thread')
const host = parentPort
let queue = Promise.resolve()

host.on('message', (message: Untyped) => {
  if (!isObject(message) || !isInteger(message.session) || !isString(message.workerArgv)) return
  const { session, workerArgv } = message
  const port: Untyped = message.port
  if (!(port instanceof MessagePort)) return
  queue = queue.then(() => serve(session, workerArgv, port))
})

async function serve(session: number, workerArgv: string, port: MessagePort): Promise<void> {
  const ok = await lead(workerArgv, port).then(
    () => true,
    (error: Untyped) => {
      const reason = error instanceof Error ? error.message : String(error)
      console.error(redactSecrets(`the store's leader stopped with an error: ${reason}`))
      return false
    },
  )
  port.close()
  host.postMessage({ session, ok })
}

async function lead(workerArgv: string, port: MessagePort): Promise<void> {
  const read = reader()
  const args = read.object(read.object(parseJson(workerArgv), 'workerArgv').extraArgs, 'extraArgs')
  const directory = read.string(args, 'directory')
  const stopProgress = read.boolean(args, 'countEvents')
    ? sendOpenProgress(read.string(args, 'progressChannel'), await eventCount(directory))
    : undefined
  try {
    const marked = await markEventsSynced(directory)
    if (marked.kind === 'failed') {
      console.error(
        redactSecrets(
          `marking the event log as synced failed, so LiveStore keeps every event in memory: ${marked.reason}`,
        ),
      )
    }
    const exit = await Effect.runPromiseExit(
      makeWorkerEffect({ schema, runnerLayer: portRunnerLayer(port) }),
    )
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw Cause.squash(exit.cause)
  } finally {
    stopProgress?.()
  }
}
