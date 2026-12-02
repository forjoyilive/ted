import { BroadcastChannel, threadId, type Worker } from 'node:worker_threads'
import { isInteger, isObject, type Untyped } from '@ted/protocol/parse'

const exitWaitMs = 30_000

export function announceLeaderThread(channelName: string): void {
  const channel = new BroadcastChannel(channelName)
  channel.unref()
  channel.postMessage({ leaderThreadId: threadId })
}

export function followLeaderThread(channelName: string) {
  const started = new Map<number, { worker: Worker; exit: Promise<void> }>()
  let leaderId: number | undefined
  let leader: { worker: Worker; exit: Promise<void> } | undefined
  const channel = new BroadcastChannel(channelName)
  channel.unref()
  const stopFollowing = () => {
    process.off('worker', onWorker)
    channel.close()
    if (leaderId !== undefined) leader ??= started.get(leaderId)
    started.clear()
  }
  const onWorker = (worker: Worker) => {
    const exit = new Promise<void>((resolve) => worker.once('exit', () => resolve()))
    started.set(worker.threadId, { worker, exit })
  }
  channel.onmessage = (message) => {
    const data: Untyped = message instanceof MessageEvent ? message.data : undefined
    if (!isObject(data) || !isInteger(data.leaderThreadId)) return
    leaderId = data.leaderThreadId
    stopFollowing()
  }
  process.on('worker', onWorker)
  return {
    stopFollowing,
    async exited(): Promise<void> {
      stopFollowing()
      if (!leader) return
      const { worker, exit } = leader
      let timer: NodeJS.Timeout | undefined
      const gaveUp = await Promise.race([
        exit.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), exitWaitMs)
        }),
      ])
      clearTimeout(timer)
      if (gaveUp) await worker.terminate()
    },
  }
}
