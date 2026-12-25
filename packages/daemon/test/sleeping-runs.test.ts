import { existsSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { runFiles } from '../src/runs/host-files.ts'
import { createSleepingRuns } from '../src/runs/sleeping-runs.ts'
import { makeTempHome } from './helpers.ts'

const id = 'sleeping'
const host = 42
const agent = 43

async function fixture(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const { home, cleanup } = await makeTempHome()
  onTestFinished(async () => {
    vi.useRealTimers()
    await cleanup()
  })
  const dir = path.join(home, id)
  await mkdir(dir)
  const files = runFiles(dir)
  await writeFile(files.input, 'old\n')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const state = { locked: true, paused: false, owned: false }
  const signal = vi.fn()
  const wakeFailed = vi.fn()
  const woke = vi.fn()
  const confirmOwner = vi.fn(async () => state.owned)
  const newWorkHold = vi.fn(() => (state.paused ? 'paused' : undefined))
  const runs = createSleepingRuns({
    runsDir: home,
    pollMs: 100,
    stopGraceMs: 1_000,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    isLockHeld: () => state.locked,
    holdsLock: async () => true,
    confirmOwner,
    parentOf: async () => host,
    hostExited: () => false,
    signal,
    shuttingDown: () => false,
    closed: () => false,
    refuseWhileShuttingDown() {},
    canRestore: () => true,
    finished: () => false,
    envReady: () => true,
    newWorkHold,
    stateChanged() {},
    woke,
    wakeFailed,
    oneLine: (text) => text,
  })
  expect(await runs.putToSleep(id, host, agent, () => true)).toBe(true)
  const controller = new AbortController()
  const resume = async (launch: (offset: number) => Promise<void>) => {
    await runs.waitForHost(id, false, controller.signal)
    await runs.resume(id, true, controller.signal, launch)
  }
  return { runs, state, signal, woke, wakeFailed, confirmOwner, newWorkHold, files, resume }
}

test('a queued wake waits for new work to resume and uses the saved input offset', async ({
  onTestFinished,
}) => {
  const { runs, state, newWorkHold, resume, files, woke } = await fixture(onTestFinished)
  state.paused = true
  state.locked = false
  runs.requestWake(id)
  const launch = vi.fn(async () => {})
  const pending = resume(launch)
  await vi.advanceTimersByTimeAsync(300)
  expect(newWorkHold).toHaveReturnedWith('paused')
  expect(launch).not.toHaveBeenCalled()
  expect(existsSync(files.asleep)).toBe(true)
  state.paused = false
  await vi.advanceTimersByTimeAsync(100)
  await pending
  expect(launch).toHaveBeenCalledExactlyOnceWith(4)
  expect(woke).toHaveBeenCalledExactlyOnceWith(id)
  expect(existsSync(files.asleep)).toBe(false)
})

test('a failed wake rejects current waiters and backs off before retrying', async ({
  onTestFinished,
}) => {
  const { runs, state, resume, wakeFailed, woke } = await fixture(onTestFinished)
  state.locked = false
  const launch = vi.fn(async () => {}).mockRejectedValueOnce(new Error('failed start'))
  const rejected = expect(runs.wake(id)).rejects.toThrow('failed start')
  const pending = resume(launch)
  await vi.advanceTimersByTimeAsync(0)
  await rejected
  expect(wakeFailed).toHaveBeenCalledExactlyOnceWith(id, 1, 'failed start')
  const retry = runs.wake(id)
  await vi.advanceTimersByTimeAsync(999)
  expect(launch).toHaveBeenCalledTimes(1)
  expect(woke).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await Promise.all([pending, retry])
  expect(launch).toHaveBeenCalledTimes(2)
  expect(runs.has(id)).toBe(false)
})

test('direct input times out after 20 seconds even if an exit record arrived before lock release', async ({
  onTestFinished,
}) => {
  const { runs, state, resume } = await fixture(onTestFinished)
  const launch = vi.fn(async () => {})
  const pending = resume(launch)
  const failed = vi.fn()
  const input = runs.wakeForInput(id).catch(failed)
  await vi.advanceTimersByTimeAsync(19_999)
  expect(failed).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await input
  expect(failed).toHaveBeenCalledWith(
    expect.objectContaining({ status: 409, message: expect.stringContaining('wasn’t sent') }),
  )
  state.locked = false
  await vi.advanceTimersByTimeAsync(200)
  expect(launch).not.toHaveBeenCalled()
  await runs.wakeForInput(id)
  await vi.advanceTimersByTimeAsync(100)
  await pending
  expect(launch).toHaveBeenCalledTimes(1)
})

test('cleanup retries an inconclusive ownership check before killing a host that ignored SIGTERM', async ({
  onTestFinished,
}) => {
  const { runs, state, signal, confirmOwner } = await fixture(onTestFinished)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(confirmOwner).toHaveBeenCalledTimes(1)
  expect(signal.mock.calls).toEqual([[host, 'SIGTERM']])
  state.owned = true
  await vi.advanceTimersByTimeAsync(100)
  expect(signal.mock.calls).toEqual([
    [host, 'SIGTERM'],
    [agent, 'SIGKILL'],
    [host, 'SIGKILL'],
  ])
  runs.endRest(id)
  await vi.advanceTimersByTimeAsync(500)
  expect(confirmOwner).toHaveBeenCalledTimes(2)
})

test('recovery resumes from the marker when input arrived during shutdown', async ({
  onTestFinished,
}) => {
  const { runs, state, files, resume } = await fixture(onTestFinished)
  runs.endRest(id)
  state.locked = false
  await appendFile(files.input, 'new\n')
  const finishRecovery = runs.recover(id)
  expect(runs.has(id)).toBe(true)
  await finishRecovery?.()
  const launch = vi.fn(async () => {})
  await resume(launch)
  expect(launch).toHaveBeenCalledExactlyOnceWith(4)
  expect(existsSync(files.asleep)).toBe(false)
})
