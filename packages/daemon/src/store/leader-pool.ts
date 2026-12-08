import { EventEmitter } from 'node:events'
import {
  MessageChannel,
  type MessagePort,
  type TransferListItem,
  Worker,
} from 'node:worker_threads'
import { isArray, isBoolean, isInteger, isObject, type Untyped } from '@ted/protocol/parse'

const closeWaitMs = 30_000
const hostUrl = new URL('./leader-worker.ts', import.meta.url)

type Host = { worker: Worker; exited: boolean }

let idle: Host | undefined
let lastSession = 0

function startHost(): Host {
  const worker = new Worker(hostUrl, { execArgv: ['--enable-source-maps'] })
  const host: Host = { worker, exited: false }
  worker.on('error', () => {})
  worker.once('exit', () => {
    host.exited = true
    if (idle === host) idle = undefined
  })
  return host
}

function takeHost(): Host {
  const host = idle
  idle = undefined
  if (host === undefined || host.exited) return startHost()
  host.worker.ref()
  return host
}

function putBack(host: Host): void {
  if (host.exited) return
  if (idle !== undefined) {
    void host.worker.terminate()
    return
  }
  host.worker.unref()
  idle = host
}

class LeaderSession extends EventEmitter {
  readonly #host: Host
  readonly #port: MessagePort
  readonly #finished = Promise.withResolvers<void>()
  readonly #stopListening: () => void
  #ended = false
  #closing = false
  #reserved = false

  constructor(host: Host, workerArgv: string) {
    super()
    this.#host = host
    const session = ++lastSession
    const { port1, port2 } = new MessageChannel()
    this.#port = port1
    this.on('newListener', (event) => {
      if (event !== 'message' || port1.listenerCount('message') > 0) return
      port1.on('message', (message) => this.emit('message', message))
    })
    port1.on('messageerror', (error) => this.#emitError('messageerror', error))
    const onHostMessage = (message: Untyped) => {
      if (!isObject(message) || message.session !== session || !isBoolean(message.ok)) return
      void this.#end(message.ok, message.ok ? 0 : 1)
    }
    const onError = (error: Error) => this.#emitError('error', error)
    const onExit = (code: Untyped) => void this.#end(false, isInteger(code) ? code : 1)
    host.worker.on('message', onHostMessage)
    host.worker.on('error', onError)
    host.worker.once('exit', onExit)
    this.#stopListening = () => {
      host.worker.off('message', onHostMessage)
      host.worker.off('error', onError)
      host.worker.off('exit', onExit)
    }
    host.worker.postMessage({ session, workerArgv, port: port2 }, [port2])
  }

  postMessage(message: Untyped, transfer?: readonly TransferListItem[]): void {
    if (isArray(message) && message[0] === 1) this.#closing = true
    this.#port.postMessage(message, transfer)
  }

  async terminate(): Promise<number> {
    if (this.#closing) await this.closed()
    else await this.kill()
    return 1
  }

  async closed(): Promise<void> {
    const timer = setTimeout(() => void this.kill(), closeWaitMs)
    try {
      await this.#finished.promise
    } finally {
      clearTimeout(timer)
    }
  }

  async kill(): Promise<void> {
    await this.#end(false, 1)
  }

  release(): void {
    if (!this.#reserved) return
    this.#reserved = false
    putBack(this.#host)
  }

  async discard(): Promise<void> {
    if (!this.#ended) {
      await this.kill()
      return
    }
    if (!this.#reserved) return
    this.#reserved = false
    if (!this.#host.exited) await this.#host.worker.terminate()
  }

  #emitError(event: 'error' | 'messageerror', error: Error): void {
    if (this.listenerCount(event) > 0) this.emit(event, error)
  }

  async #end(reusable: boolean, code: number): Promise<void> {
    if (this.#ended) return this.#finished.promise
    this.#ended = true
    this.#stopListening()
    this.#port.close()
    if (reusable) {
      this.#reserved = true
      this.#host.worker.unref()
    } else if (!this.#host.exited) await this.#host.worker.terminate()
    this.emit('exit', code)
    this.#finished.resolve()
  }
}

export type LeaderLease = {
  spawnWorker: (workerArgv: string) => LeaderSession
  closed: () => Promise<void>
  abandon: () => Promise<void>
}

export function leaseLeader(): LeaderLease {
  let session: LeaderSession | undefined
  return {
    spawnWorker(workerArgv) {
      session = new LeaderSession(takeHost(), workerArgv)
      return session
    },
    async closed() {
      await session?.closed()
      session?.release()
    },
    async abandon() {
      await session?.discard()
    },
  }
}
