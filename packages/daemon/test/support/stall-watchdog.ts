import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread, threadId, Worker } from 'node:worker_threads'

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
  pauseMs?: number
}): StallWatchdog | undefined {
  if (!isMainThread) return undefined
  const beats = new Int32Array(new SharedArrayBuffer(4))
  // In jsdom test files Vite rewrites a relative URL built from import.meta.url into a web
  // asset URL, which Worker refuses, so build a file path instead.
  const workerFile = join(dirname(fileURLToPath(import.meta.url)), 'stall-watchdog-worker.ts')
  // A worker terminated mid-sample never runs its own cleanup, so this thread removes the folder.
  const sampleDir =
    process.platform === 'darwin'
      ? join(tmpdir(), `ted-stall-${process.pid}-${threadId}`)
      : undefined
  const worker = new Worker(workerFile, {
    workerData: {
      beats,
      file: options.file,
      warnMs: options.warnMs ?? stallWarnMs,
      killMs: options.killMs ?? stallKillMs,
      pauseMs: options.pauseMs ?? 5_000,
      pid: process.pid,
      sampleDir,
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
      if (sampleDir) rmSync(sampleDir, { recursive: true, force: true })
    },
  }
}
