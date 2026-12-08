import { BroadcastChannel } from 'node:worker_threads'
import { isInteger, isObject, type Untyped } from '@ted/protocol/parse'
import type { OpenProgress } from './types.ts'

const forwardEvery = 100
const flushAfterMs = 50
const lastCountsWaitMs = 2_000

let onMaterialized: ((count: number) => void) | undefined

export function receiveOpenProgress(
  channelName: string,
  onProgress: ((progress: OpenProgress) => void) | undefined,
) {
  const channel = new BroadcastChannel(channelName)
  channel.unref()
  let done = 0
  let total = 0
  let finished: (() => void) | undefined
  channel.onmessage = (message) => {
    const data: Untyped = message instanceof MessageEvent ? message.data : undefined
    if (isObject(data) && isInteger(data.total)) {
      total = data.total
      return
    }
    if (isObject(data) && data.finished === true) {
      finished?.()
      return
    }
    if (!isInteger(data)) return
    done += data
    onProgress?.({ done: Math.min(done, total), total })
  }
  return async (opened: boolean) => {
    if (opened && onProgress) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, lastCountsWaitMs)
        finished = () => {
          clearTimeout(timer)
          resolve()
        }
        channel.postMessage('opened')
      })
    }
    channel.close()
  }
}

export function sendOpenProgress(channelName: string, total: number): () => void {
  const channel = new BroadcastChannel(channelName)
  channel.unref()
  channel.postMessage({ total })
  let pending = 0
  let timer: NodeJS.Timeout | undefined
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    if (pending === 0) return
    channel.postMessage(pending)
    pending = 0
  }
  const count = (materialized: number) => {
    pending += materialized
    if (pending >= forwardEvery) flush()
    else timer ??= setTimeout(flush, flushAfterMs)
  }
  const stop = () => {
    clearTimeout(timer)
    timer = undefined
    channel.close()
    if (onMaterialized === count) onMaterialized = undefined
  }
  channel.onmessage = () => {
    flush()
    channel.postMessage({ finished: true })
    stop()
  }
  onMaterialized = count
  return stop
}

export function counted<T extends Record<string, (...args: never[]) => unknown>>(handlers: T): T {
  return Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [
      name,
      (...args: never[]) => {
        onMaterialized?.(1)
        return handler(...args)
      },
    ]),
  ) as T
}
