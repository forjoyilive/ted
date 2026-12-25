import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { isInteger, isObject, parseJson } from '@ted/protocol/parse'
import { RequestError } from '../errors.ts'
import { runFiles } from './host-files.ts'

interface SleepOptions {
  runsDir: string
  pollMs: number
  stopGraceMs: number
  now(): number
  sleep(ms: number): Promise<void>
  isLockHeld(lock: string): boolean
  holdsLock(lock: string, pid: number): Promise<boolean>
  confirmOwner(lock: string, pid: number): Promise<boolean>
  parentOf(pid: number): Promise<number | undefined>
  hostExited(pid: number): boolean
  signal(pid: number, name: NodeJS.Signals): void
  shuttingDown(): boolean
  closed(): boolean
  refuseWhileShuttingDown(): void
  canRestore(runId: string): boolean
  finished(runId: string): boolean
  envReady(): boolean
  newWorkHold(): string | undefined
  stateChanged(runId: string, state: 'asleep' | 'awake' | 'finished'): void
  woke(runId: string): void
  wakeFailed(runId: string, count: number, message: string): void
  oneLine(text: string): string
}

interface Resting {
  inputFrom: number
  wake: boolean
  failures: number
  retryAt: number
  waiters: Set<{ resolve: () => void; reject: (error: Error) => void }>
  pid: number | undefined
  hostGone: AbortController
}

function restingFrom(files: ReturnType<typeof runFiles>): { inputFrom: number } | undefined {
  let fd: number | undefined
  try {
    fd = openSync(files.asleep, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > 1024) return undefined
    const bytes = Buffer.alloc(info.size)
    readSync(fd, bytes, 0, info.size, 0)
    const marker = parseJson(bytes.toString('utf8'))
    const inputFrom = isObject(marker) ? marker.inputFrom : undefined
    return isInteger(inputFrom) && inputFrom >= 0 ? { inputFrom } : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function createSleepingRuns(options: SleepOptions) {
  const {
    runsDir,
    pollMs,
    stopGraceMs,
    now,
    sleep,
    isLockHeld,
    holdsLock,
    parentOf,
    signal,
    oneLine,
    refuseWhileShuttingDown,
  } = options
  const asleep = new Map<string, Resting>()

  function rest(runId: string, inputFrom: number, pid?: number): AbortSignal {
    const gone = new AbortController()
    if (pid === undefined) gone.abort()
    asleep.set(runId, {
      inputFrom,
      wake: false,
      failures: 0,
      retryAt: 0,
      waiters: new Set(),
      hostGone: gone,
      pid,
    })
    options.stateChanged(runId, 'asleep')
    return gone.signal
  }

  function restFromMarker(runId: string, inputFrom: number): void {
    if (!options.canRestore(runId)) {
      rmSync(runFiles(path.join(runsDir, runId)).asleep, { force: true })
      return
    }
    rest(runId, inputFrom)
    let size = 0
    try {
      size = statSync(runFiles(path.join(runsDir, runId)).input).size
    } catch {}
    const resting = asleep.get(runId)
    if (resting && size > inputFrom) resting.wake = true
  }

  function endRest(runId: string): void {
    const resting = asleep.get(runId)
    if (!resting) return
    asleep.delete(runId)
    resting.hostGone.abort()
    options.woke(runId)
    const stopped = new RequestError(409, 'The Run stopped before its agent started again')
    for (const waiter of resting.waiters) waiter.reject(stopped)
    if (options.finished(runId)) {
      rmSync(runFiles(path.join(runsDir, runId)).asleep, { force: true })
      options.stateChanged(runId, 'finished')
    }
  }

  async function wakeAsked(resting: Resting, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted()
      if (resting.wake && options.envReady() && now() >= resting.retryAt) {
        if (options.newWorkHold() === undefined) return
      }
      await sleep(pollMs)
    }
  }

  function refuseWake(): void {
    refuseWhileShuttingDown()
    const hold = options.newWorkHold()
    if (hold !== undefined)
      throw new RequestError(409, `Ted isn’t starting agents right now: ${hold}`)
  }

  function wake(runId: string): Promise<void> {
    const resting = asleep.get(runId)
    if (!resting) return Promise.resolve()
    refuseWake()
    resting.wake = true
    return new Promise((resolve, reject) => resting.waiters.add({ resolve, reject }))
  }

  function recover(runId: string) {
    const files = runFiles(path.join(runsDir, runId))
    const marker = restingFrom(files)
    if (!marker) return
    if (!isLockHeld(files.lock)) restFromMarker(runId, marker.inputFrom)
    return async () => {
      if (asleep.has(runId)) return
      for (let waited = 0; isLockHeld(files.lock) && waited < stopGraceMs; waited += pollMs) {
        await sleep(pollMs)
      }
      if (isLockHeld(files.lock)) rmSync(files.asleep, { force: true })
      else restFromMarker(runId, marker.inputFrom)
    }
  }

  function waitForHost(runId: string, hostGone: boolean, signal: AbortSignal) {
    const pid = asleep.get(runId)?.pid
    if (pid === undefined) return
    const { lock } = runFiles(path.join(runsDir, runId))
    return waitForExit(lock, pid, hostGone, signal)
  }

  async function waitForExit(lock: string, pid: number, hostGone: boolean, signal: AbortSignal) {
    // The exit record precedes lock release. Another process can acquire it before we poll.
    while (!hostGone && isLockHeld(lock) && !options.hostExited(pid)) {
      if (signal.aborted || options.closed()) break
      await sleep(pollMs)
    }
  }

  async function resume(
    runId: string,
    idle: boolean,
    signal: AbortSignal,
    launch: (inputFrom: number) => Promise<void>,
  ) {
    const resting = asleep.get(runId)
    if (!resting) throw new Error('Run is not asleep')
    if (!idle) resting.wake = true
    resting.hostGone.abort()
    for (;;) {
      await wakeAsked(resting, signal)
      try {
        await launch(resting.inputFrom)
        break
      } catch (error) {
        if (signal.aborted) throw error
        console.error(`couldn’t start Run ${runId}’s agent again; trying later:`, error)
        resting.failures += 1
        resting.retryAt = now() + Math.min(60_000, stopGraceMs * resting.failures)
        const failure = error instanceof Error ? error : new Error(String(error))
        for (const waiter of resting.waiters) waiter.reject(failure)
        resting.waiters.clear()
        options.wakeFailed(runId, resting.failures, failure.message)
      }
    }
    rmSync(runFiles(path.join(runsDir, runId)).asleep, { force: true })
    asleep.delete(runId)
    options.stateChanged(runId, 'awake')
    for (const waiter of resting.waiters) waiter.resolve()
    options.woke(runId)
  }

  async function putToSleep(
    runId: string,
    pid: number,
    agentPid: number | undefined,
    ready: () => boolean,
  ) {
    const files = runFiles(path.join(runsDir, runId))
    const agent =
      agentPid !== undefined && (await parentOf(agentPid)) === pid ? agentPid : undefined
    if (!(await holdsLock(files.lock, pid)) || !ready()) return false
    let inputFrom = 0
    try {
      inputFrom = statSync(files.input).size
    } catch {}
    const temporary = `${files.asleep}.tmp`
    rmSync(temporary, { force: true })
    writeFileSync(temporary, JSON.stringify({ inputFrom }), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, files.asleep)
    const gone = rest(runId, inputFrom, pid)
    signal(pid, 'SIGTERM')
    void finishSleep(runId, files.lock, pid, agent, gone).catch((error: Error) =>
      console.error(`couldn’t end Run ${runId}’s host:`, oneLine(error.message)),
    )
    return true
  }

  async function finishSleep(
    runId: string,
    lock: string,
    pid: number,
    agent: number | undefined,
    gone: AbortSignal,
  ): Promise<void> {
    const started = now()
    const pending = () => !options.shuttingDown() && !gone.aborted && isLockHeld(lock)
    while (now() - started < stopGraceMs && pending()) await sleep(pollMs)
    if (!pending()) return
    const host = `Run ${runId}’s host (PID ${pid})`
    console.warn(oneLine(`${host} still holds its lock after ${now() - started} ms`))
    const confirm = options.confirmOwner
    let delay = pollMs
    let warned = false
    while (pending()) {
      const owned = await confirm(lock, pid)
      if (!pending()) return
      if (owned) {
        const child = agent !== undefined && (await parentOf(agent)) === pid
        if (!pending()) return
        if (child) signal(agent, 'SIGKILL')
        signal(pid, 'SIGKILL')
      } else if (!warned) {
        console.warn(
          oneLine(`Couldn’t confirm ${host} owns the lock. Retrying without signaling it.`),
        )
        warned = true
      }
      await sleep(delay)
      delay = Math.min(delay * 2, 2_000)
    }
  }

  async function wakeForInput(runId: string): Promise<void> {
    const resting = asleep.get(runId)
    if (!resting) return
    const gone = resting.hostGone.signal
    if (!gone.aborted) {
      await new Promise<void>((resolve, reject) => {
        const ready = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          gone.removeEventListener('abort', ready)
          reject(
            new RequestError(
              409,
              'The previous agent is still stopping. Your message wasn’t sent. Try again shortly.',
            ),
          )
        }, 20_000)
        gone.addEventListener('abort', ready, { once: true })
      })
    }
    resting.wake = true
  }

  return {
    putToSleep,
    recover,
    endRest,
    waitForHost,
    resume,
    wakeForInput,
    wake,
    refuseWake,
    has: (runId: string) => asleep.has(runId),
    requestWake(runId: string) {
      refuseWhileShuttingDown()
      const resting = asleep.get(runId)
      if (resting) resting.wake = true
    },
  }
}
