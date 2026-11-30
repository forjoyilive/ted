import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread, Worker } from 'node:worker_threads'

export const stallWarnMs = 15_000
export const stallKillMs = 60_000

export interface StallWatchdog {
  doing(label: string): void
  stop(): Promise<void>
}

// Vitest’s test and hook timeouts are timers on the test thread. A daemon started in-process
// can block that thread, and then no timeout fires. This second thread notices and reports it.
export function startStallWatchdog(options: {
  file: string
  warnMs?: number
  killMs?: number
}): StallWatchdog | undefined {
  if (!isMainThread) return undefined
  const beats = new Int32Array(new SharedArrayBuffer(4))
  // In jsdom test files Vite rewrites a relative URL built from import.meta.url into a web
  // asset URL, which Worker refuses, so build a file path instead.
  const workerFile = join(dirname(fileURLToPath(import.meta.url)), 'stall-watchdog-worker.ts')
  const worker = new Worker(workerFile, {
    workerData: {
      beats,
      file: options.file,
      warnMs: options.warnMs ?? stallWarnMs,
      killMs: options.killMs ?? stallKillMs,
      pid: process.pid,
    },
    stdout: false,
    stderr: false,
  })
  worker.unref()
  const heartbeat = setInterval(() => Atomics.add(beats, 0, 1), 250)
  heartbeat.unref()
  return {
    doing(label) {
      worker.postMessage(label)
    },
    async stop() {
      clearInterval(heartbeat)
      await worker.terminate()
    },
  }
}
