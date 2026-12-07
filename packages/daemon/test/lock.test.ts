import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDaemonInfo, tedPaths } from '@ted/protocol'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { DaemonAlreadyRunningError, type RunningDaemon, startDaemon } from '../src/index.ts'
import { acquireLock, holdsLock, tryLock, waitForLock } from '../src/lock.ts'
import { makeTempHome, waitUntil } from './helpers.ts'

const mainPath = fileURLToPath(new URL('../src/main.ts', import.meta.url))

let home: string
let cleanup: () => Promise<void>
let daemon: RunningDaemon | undefined

beforeEach(async () => {
  ;({ home, cleanup } = await makeTempHome())
})

afterEach(async () => {
  await daemon?.stop()
  daemon = undefined
  await cleanup()
})

test('a second daemon on the same Ted home is refused while the first runs', async () => {
  daemon = await startDaemon({ home, version: '9.9.9' })

  await expect(startDaemon({ home, version: '9.9.9' })).rejects.toBeInstanceOf(
    DaemonAlreadyRunningError,
  )
})

test('stopping a daemon twice, even while the first stop is still running, releases its lock once', async () => {
  daemon = await startDaemon({ home, version: '9.9.9' })

  await Promise.all([daemon.stop(), daemon.stop()])
  await daemon.stop()

  const next = tryLock(tedPaths(home).daemonLock)
  expect(next).toBeDefined()
  next?.release()
})

test('the lock is released when the daemon process is killed', async () => {
  const child = spawn(process.execPath, [mainPath], {
    env: { ...process.env, TED_HOME: home },
    stdio: 'ignore',
  })
  try {
    await waitUntil(() => readDaemonInfo(home), 'the daemon to start')
    await expect(startDaemon({ home, version: '9.9.9' })).rejects.toBeInstanceOf(
      DaemonAlreadyRunningError,
    )

    await killAndWait(child)
    daemon = await startDaemon({ home, version: '9.9.9' })

    expect(daemon.port).toBeGreaterThan(0)
  } finally {
    await killAndWait(child)
  }
})

test.each([1, 2, 3, 4, 5, 6])(
  'only one of several daemons starting at once wins (batch %i of 6)',
  async (batch) => {
    for (let trial = 0; trial < 25; trial++) {
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, () => startDaemon({ home, version: '9.9.9', lockWaitMs: 0 })),
      )
      const winners = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      const losers = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []))
      await Promise.all(winners.map((d) => d.stop()))

      expect(winners, `batch ${batch}, trial ${trial}`).toHaveLength(1)
      for (const reason of losers) expect(reason).toBeInstanceOf(DaemonAlreadyRunningError)
    }
  },
  90_000,
)

test('a starting daemon waits out a brief hold of its lock, such as a probe or a daemon stopping', async () => {
  const file = tedPaths(home).daemonLock
  const probe = tryLock(file)
  expect(probe).toBeDefined()
  const acquiring = acquireLock(file)
  probe?.release()

  const lock = await acquiring
  lock.release()
})

test('a host waits out a brief probe of its lock, but not a lock someone keeps', async () => {
  const file = path.join(home, 'host.lock')
  const probe = tryLock(file)
  setTimeout(() => probe?.release(), 100)
  const won = await waitForLock(file, 2_000)
  expect(won).toBeDefined()
  expect(await waitForLock(file, 200)).toBeUndefined()
  won?.release()
})

test('holdsLock is true only for the process holding the lock', async () => {
  const daemonProcess = spawn(process.execPath, [mainPath], {
    env: { ...process.env, TED_HOME: home },
    stdio: 'ignore',
  })
  const other = spawn('sleep', ['60'], { env: { ...process.env }, stdio: 'ignore' })
  try {
    await waitUntil(() => readDaemonInfo(home), 'the daemon to start')
    const lock = path.join(home, 'daemon-lock.db')

    expect(await holdsLock(lock, Number(daemonProcess.pid))).toBe(true)
    expect(await holdsLock(lock, Number(other.pid))).toBe(false)
    expect(await holdsLock(lock, 1)).toBe(false)
    expect(await holdsLock(path.join(home, 'missing.db'), Number(daemonProcess.pid))).toBe(false)
  } finally {
    await Promise.all([killAndWait(daemonProcess), killAndWait(other)])
  }
})

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
}
