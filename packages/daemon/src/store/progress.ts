import { BroadcastChannel } from 'node:worker_threads'
import { isInteger, isObject, type Untyped } from '@ted/protocol/parse'
import type { OpenProgress } from './types.ts'

const forwardEvery = 100
const flushAfterMs = 50

let onMaterialized: ((count: number) => void) | undefined

export function receiveOpenProgress(
  channelName: string,
  onProgress: ((progress: OpenProgress) => void) | undefined,
) {
  const channel = new BroadcastChannel(channelName)
  channel.unref()
  let done = 0
  let total = 0
  channel.onmessage = (message) => {
    const data: Untyped = message instanceof MessageEvent ? message.data : undefined
    if (isObject(data) && isInteger(data.total)) {
      total = data.total
      return
    }
    if (!isInteger(data)) return
    done += data
    onProgress?.({ done: Math.min(done, total), total })
  }
  return (opened: boolean) => {
    channel.postMessage('opened')
    channel.close()
    if (opened && done < total) onProgress?.({ done: total, total })
  }
}

export function sendOpenProgress(channelName: string) {
  const channel = new BroadcastChannel(channelName)
  channel.unref()
  let pending = 0
  let timer: NodeJS.Timeout | undefined
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    if (pending === 0) return
    channel.postMessage(pending)
    pending = 0
  }
  channel.onmessage = () => {
    onMaterialized = undefined
    clearTimeout(timer)
    channel.close()
  }
  onMaterialized = (count) => {
    pending += count
    if (pending >= forwardEvery) flush()
    else timer ??= setTimeout(flush, flushAfterMs)
  }
  return {
    total(count: number) {
      channel.postMessage({ total: count })
    },
  }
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
