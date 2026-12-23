import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { appendFile, lstat, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type {
  AgentKind,
  Attachment,
  Billing,
  PermissionMode,
  PlanWindow,
  Run,
  RunEnding,
  RunProblem,
  RunState,
} from '@ted/protocol'
import {
  antigravityPlanNotice,
  filterTedEnv,
  isBilledAgent,
  piSandboxQuestion,
  runTokenEnv,
} from '@ted/protocol'
import { isInteger, isObject, parseJson } from '@ted/protocol/parse'
import { chatToolPolicy } from '@ted/protocol/run'
import { AgentDisabledError } from '../agent-eligibility.ts'
import {
  type AutoModeSignal,
  type CredentialReport,
  hidesText,
  type PermissionPrompt,
  type PermissionReply,
  type UsageSignal,
} from '../agents/agent.ts'
import type { AgentLaunch, Agents } from '../agents/index.ts'
import { RequestError } from '../errors.ts'
import type { MakeDirectory } from '../files.ts'
import type { IdleTimer } from '../idle.ts'
import { holdsLock, isLockHeld } from '../lock.ts'
import { type MemoryWatch, type MemoryWatching, runKilledForMemory } from '../memory-kills.ts'
import { nodeEntry, shellScript } from '../node-entry.ts'
import {
  acquireRunPermissions,
  factoryPermissions,
  runPermissions,
  withRunPermissions,
} from '../permissions.ts'
import { workCommand } from '../priority.ts'
import { redactSecrets } from '../redact.ts'
import type { RunTokens } from '../run-token.ts'
import type { Sandbox } from '../sandbox.ts'
import { sideFolder } from '../side-chats/context.ts'
import { signalGroup, signalProcess } from '../signal.ts'
import type { StorageLocations } from '../storage-locations.ts'
import type { RunFlags, TedStore } from '../store/index.ts'
import { isReservedEnvName } from '../workflow/check.ts'
import { fixedPromptTexts } from '../workflow/workflow.ts'
import {
  forGeneration,
  type HostRecord,
  type LaunchFile,
  type LaunchSandbox,
  oldestHostProtocol,
  type QueuedInput,
  readQueuedInput,
  runFiles,
} from './host-files.ts'
import { sleepKind } from './idle-sleep.ts'
import { grantInput, inputConsumed, inputPending, revokeInput } from './input-permits.ts'
import {
  initializeLaunchAuthority,
  launchAuthority,
  revokeLaunchAuthority,
} from './launch-authority.ts'
import { parsedOutput } from './parsed-output.ts'
import { piFilesText } from './pi-files.ts'
import { piSandboxScope } from './pi-sandbox.ts'
import { createRunOutput, type RunOutputReader } from './run-output.ts'

const hostMain = fileURLToPath(new URL('./host/main.ts', import.meta.url))
const defaultCli = fileURLToPath(new URL('../../../cli/src/main.ts', import.meta.url))
const pollMs = 150
const lockCheckMs = 1000
const batchBytes = 1024 * 1024

export interface RunManagerOptions {
  home: string
  store: TedStore
  agents: Agents
  tokens: RunTokens
  idle?: IdleTimer
  cliPath?: string
  env?: () => NodeJS.ProcessEnv
  oldestHost?: number
  stopGraceMs?: number
  wakeTimeoutMs?: number
  sleepHostHoldsLock?: typeof holdsLock
  onWakeHeld?: () => void
  inputAckMs?: number
  inputRetries?: number
  inputRetryMs?: number
  memory?: MemoryWatch
  mkdir?: MakeDirectory
  sandbox?: Pick<Sandbox, 'problem'>
  sandboxProgram?: string
  storageLocations?: StorageLocations
}

export interface DispatchOptions {
  revocable: boolean
  signal?: AbortSignal
  forwarded?: () => void
}

export class InputNotPickedUp extends Error {
  constructor() {
    super(
      'The agent did not acknowledge its queued input; Retry will check the saved delivery before sending again',
    )
  }
}

export class RunEndedBeforeInput extends Error {
  constructor() {
    super('The Run ended before the agent read its queued input')
  }
}

export interface RunObserver {
  finished?(run: Run, ending: { stopped: boolean; lastLines: string[] }): void
  stoppedOutside?(run: Run, at: string | undefined): void
  authFailed?(run: Run, provider?: string): void
  accepted?(run: Run, texts: string[]): void
  boundary?(run: Run): void
  settled?(run: Run): void
  turnEnded?(run: Run, at: string | undefined): void
  usage?(run: Run, signal: UsageSignal): void
  credential?(run: Run, report: CredentialReport): void
  planUsage?(run: Run, windows: PlanWindow[]): void
  retrying?(run: Run): void
  autoMode?(run: Run, signal: AutoModeSignal): void
  wakeFailed?(run: Run, failures: number, reason: string): void
  woke?(run: Run): void
}

export type RunEnvSource = (run: Run) => Promise<Record<string, string> | undefined>

export interface StartRunInput extends Omit<RunFlags, 'usesDefaultModel'> {
  agent: AgentKind
  onStarting?: () => void
  prompt: string
  cwd: string
  taskId?: string
  id?: string
  parentRunId?: string
  name?: string
  env?: Record<string, string>
  resume?: string
  messageIds?: string[]
  permissions?: PermissionMode
  shared?: readonly string[]
}

export interface ReviveRunInput {
  flags?: RunFlags
  prompt: string
  fresh?: boolean
  messageIds?: string[]
  env?: Record<string, string>
}

export interface RunManager {
  output: RunOutputReader
  serializeStarts<T>(work: () => T | Promise<T>): Promise<T>
  start(input: StartRunInput): Promise<Run>
  revive(runId: string, input: ReviveRunInput): Promise<Run>
  restart(runId: string, flags: RunFlags): Promise<Run>
  sleep(runId: string, quietSince: number): Promise<boolean>
  asleep(runId: string): boolean
  send(runId: string, text: string, files?: readonly Attachment[]): Promise<void>
  steer(runId: string, texts: readonly string[]): Promise<void>
  dispatch(
    runId: string,
    messages: readonly { id: string; text: string }[],
    steer: boolean,
    canDispatch: (messageId?: string) => boolean,
    options?: DispatchOptions,
  ): Promise<boolean>
  retainRevocableInputs(runId: string, ids: readonly string[]): void
  inputDispatched(runId: string, messageId: string): boolean
  consumedInputs(runId: string): string[]
  acceptedInputs(runId: string): string[]
  initialInputIds(runId: string): string[]
  interrupt(runId: string): Promise<void>
  lastHeard(runId: string): number | undefined
  answerPermission(runId: string, generation: number, reply: PermissionReply): Promise<void>
  stop(runId: string): Promise<void>
  observe(observer: RunObserver): void
  envSource(source: RunEnvSource): void
  environment(): NodeJS.ProcessEnv
  stopAll(): Promise<number>
  close(): Promise<void>
}

function mergeUsage(
  before: UsageSignal | undefined,
  next: UsageSignal | undefined,
): UsageSignal | undefined {
  if (!next) return before
  if (next.limited && next.resetsAt === undefined && before?.limited && before.resetsAt) {
    return before
  }
  return next
}

const startRecordBytes = 4096

async function makeRunTemp(runDir: string): Promise<void> {
  const tmp = runFiles(runDir).tmp
  await mkdir(tmp, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  const found = await lstat(tmp)
  if (!found.isDirectory() || found.isSymbolicLink()) {
    throw new Error(
      `${tmp} isn’t a plain folder, so Ted won’t start the Run with it as its temp folder`,
    )
  }
}

export async function startRunManager(options: RunManagerOptions): Promise<RunManager> {
  const { home, store, agents, tokens } = options
  const stopGraceMs = options.stopGraceMs ?? 10_000
  const inputAckMs = options.inputAckMs ?? 10_000
  const inputRetries = options.inputRetries ?? 3
  const inputRetryMs = options.inputRetryMs ?? 3_000
  const makeDirectory = options.mkdir ?? mkdir
  const runsDir = path.join(home, 'runs')
  const binDir = path.join(home, 'bin')
  await mkdir(runsDir, { recursive: true, mode: 0o700 })
  await initializeLaunchAuthority(store, home)
  await writeTedShim(binDir, options.cliPath ?? defaultCli)

  const output = createRunOutput({ home, store })
  const following = new Map<string, Promise<void>>()
  const generations = new Map<string, Generation>()
  const stopRequested = new Set<string>()
  const launchStops = new Map<string, AbortController>()
  const memoryWatches = new Map<string, MemoryWatching>()
  const heard = new Map<string, number>()
  const observers = new Set<RunObserver>()
  const stoppedOutsideUntold: { runId: string; at: string | undefined }[] = []
  const outdated = new Set<string>()
  const replacing = new Set<string>()
  const asleep = new Map<string, Resting>()
  const launchEnvs = new Map<string, Record<string, string>>()
  let envSource: RunEnvSource | undefined
  const dispatching = new Map<string, number>()
  const stirred = new Set<string>()
  const oldestHost = options.oldestHost ?? oldestHostProtocol
  let closed = false
  let shuttingDown = false
  const refuseWhileShuttingDown = () => {
    if (shuttingDown) throw new RequestError(503, 'Ted is shutting down')
  }

  // Every launch of an agent passes here, so nothing starts Antigravity on a Google plan
  // before the human has accepted Google’s terms notice, whatever agent health last said.
  const launchBilling = (kind: AgentKind): Billing | undefined => {
    const settings = store.settings()
    if (!isBilledAgent(kind)) return undefined
    if (
      kind === 'antigravity' &&
      settings.billing.antigravity === 'subscription' &&
      !settings.antigravityPlanAccepted
    )
      throw new RequestError(409, antigravityPlanNotice)
    return settings.billing[kind]
  }

  // Every launch passes here too, so Pi outside Bypass starts only in the sandbox, or without
  // one only after the human allowed it in Settings → Providers.
  const launchSandbox = async (
    kind: AgentKind,
    runId: string,
    taskId: string | undefined,
    cwd: string,
    permissions: PermissionMode,
  ): Promise<LaunchSandbox | undefined> => {
    if (kind !== 'pi' || permissions === 'bypass') return undefined
    const side = store.sideChats.forRun(runId)
    if (side !== undefined && factoryPermissions(store, side.factoryId) === 'bypass')
      return undefined
    const problem = options.sandbox
      ? await options.sandbox.problem()
      : 'Ted has no sandbox for agents here'
    store.setPiSandboxProblem(problem)
    if (problem !== undefined) {
      if (store.settings().piUnsandboxedAllowed) return undefined
      throw new RequestError(409, piSandboxQuestion(problem))
    }
    const { scope, env } = await piSandboxScope({
      home,
      ...(options.storageLocations && { locations: options.storageLocations }),
      store,
      runId,
      taskId,
      cwd,
      env: environment(),
    })
    return {
      tedHome: home,
      scope,
      env,
      ...(options.sandboxProgram !== undefined && { program: options.sandboxProgram }),
    }
  }

  const forAgent = (
    kind: AgentKind,
    runId: string,
    taskId: string | undefined,
    text: string,
    files: readonly Attachment[] = [],
  ): Promise<string> =>
    kind === 'pi' ? piFilesText({ home, store, runId, taskId, text, files }) : Promise.resolve(text)

  const environment = (): NodeJS.ProcessEnv => {
    const base = filterTedEnv(options.env?.() ?? process.env)
    return {
      ...base,
      TED_HOME: home,
      PATH: [binDir, base.PATH].filter(Boolean).join(path.delimiter),
    }
  }

  function tell(what: 'finished' | 'authFailed', runId: string, provider?: string): void {
    const run = store.getRun(runId)
    if (!run) return
    const stopped = run.ended?.how === 'stopped'
    const lastLines = run.ended?.errorLines ?? []
    for (const observer of observers) {
      try {
        if (what === 'finished') observer.finished?.(run, { stopped, lastLines })
        else observer.authFailed?.(run, provider)
      } catch (error) {
        console.error(`a Run observer failed:`, error)
      }
    }
  }

  function tellObservers(runId: string, tell: (observer: RunObserver, run: Run) => void): void {
    const run = store.getRun(runId)
    if (!run) return
    for (const observer of observers) {
      try {
        tell(observer, run)
      } catch (error) {
        console.error(`a Run observer failed:`, error)
      }
    }
  }

  const tellAccepted = (runId: string, texts: string[]) =>
    tellObservers(runId, (observer, run) => observer.accepted?.(run, texts))

  function follow(runId: string, { revived = false } = {}): void {
    const release = options.idle?.hold()
    const controller = new AbortController()
    launchStops.set(runId, controller)
    const watching = options.memory?.watch()
    if (watching) memoryWatches.set(runId, watching)
    const done = followHostLog(runId, revived, controller.signal)
      .catch((error: unknown) => console.error(`stopped following Run ${runId}:`, error))
      .finally(() => {
        following.delete(runId)
        generations.delete(runId)
        if (launchStops.get(runId) === controller) launchStops.delete(runId)
        replacing.delete(runId)
        outdated.delete(runId)
        stopRequested.delete(runId)
        if (watching && memoryWatches.get(runId) === watching) memoryWatches.delete(runId)
        void watching?.finish()
        endRest(runId)
        stirred.delete(runId)
        release?.()
      })
    following.set(runId, done)
  }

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
    replacing.add(runId)
    store.setRunAsleep(runId, true)
    return gone.signal
  }

  function restFromMarker(runId: string, inputFrom: number): void {
    const run = store.getRun(runId)
    if (run?.state !== 'idle' || run.sessionId === undefined || !sleepKind(run, store)) {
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
    tellObservers(runId, (observer, ended) => observer.woke?.(ended))
    const stopped = new RequestError(409, 'The Run stopped before its agent started again')
    for (const waiter of resting.waiters) waiter.reject(stopped)
    if (store.getRun(runId)?.state === 'finished') {
      rmSync(runFiles(path.join(runsDir, runId)).asleep, { force: true })
      store.setRunAsleep(runId, false)
    }
  }

  async function wakeAsked(resting: Resting, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted()
      if (resting.wake && envSource !== undefined && Date.now() >= resting.retryAt) {
        if (store.newWorkHold() === undefined) return
        options.onWakeHeld?.()
      }
      await sleep(pollMs)
    }
  }

  function refuseWake(): void {
    refuseWhileShuttingDown()
    const hold = store.newWorkHold()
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

  async function followHostLog(
    runId: string,
    revived: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const files = runFiles(path.join(runsDir, runId))
    const marker = revived ? undefined : restingFrom(files)
    if (marker && !isLockHeld(files.lock)) restFromMarker(runId, marker.inputFrom)
    const held = heldRead(files)
    if (held !== undefined) store.holdRunOutput(runId, held)
    let offset = store.runReadOffset(runId)
    const agent = agents.get(store.getRun(runId)?.agent ?? 'claude')
    const generation = await generationBefore(files.log, offset, (line) =>
      agent.sessionContinuedFrom(line),
    )
    generations.set(runId, generation)
    let awaitingStart = revived || offset === 0 ? Date.now() + stopGraceMs : undefined
    let lockCheckedAt = 0
    let reconciled = false
    const last = await lastStartRecord(path.join(runsDir, runId))
    if (last?.permissions !== undefined) store.setRunPermissions(runId, last.permissions)
    if (marker && !asleep.has(runId)) {
      for (let waited = 0; isLockHeld(files.lock) && waited < stopGraceMs; waited += pollMs) {
        await sleep(pollMs)
      }
      if (isLockHeld(files.lock)) rmSync(files.asleep, { force: true })
      else restFromMarker(runId, marker.inputFrom)
    }
    if (last !== undefined && !(last.v >= oldestHost) && !asleep.has(runId)) {
      outdated.add(runId)
      if (store.getRun(runId)?.state === 'idle') void replaceWhenIdle(runId)
    }
    while (!closed) {
      const started = awaitingStart === undefined
      let batch = await readRecords(files.log, offset)
      let hostGone = false
      if (
        started &&
        batch.toOffset === offset &&
        (replacing.has(runId) || Date.now() - lockCheckedAt >= lockCheckMs)
      ) {
        lockCheckedAt = Date.now()
        if (!isLockHeld(files.lock)) {
          hostGone = true
          lockCheckedAt = 0
          batch = await readRecords(files.log, offset)
        }
      }
      if (
        awaitingStart !== undefined &&
        (batch.records.some(({ record }) => record.t === 'start') || Date.now() > awaitingStart)
      ) {
        awaitingStart = undefined
      }
      // A read in flight when Ted shuts down can hold a sleeping Run's host exit; recording it
      // here would end the Run. The next daemon reads it from the saved offset instead.
      if (signal.aborted && !stopRequested.has(runId)) return
      if (signal.aborted) replacing.delete(runId)
      const swapping = replacing.has(runId)
      if (swapping && (batch.toOffset > offset || hostGone)) {
        const exited = batch.records.some(({ record }) => record.t === 'exit')
        const kept = batch.records.filter(({ record }) => record.t !== 'exit')
        commitBatch(runId, { ...batch, records: kept }, false, generation)
        offset = batch.toOffset
        if (exited || hostGone) {
          const sleepingPid = asleep.get(runId)?.pid
          if (sleepingPid !== undefined) {
            // The exit record precedes lock release. Another process can acquire it before we poll.
            while (!hostGone && isLockHeld(files.lock) && !hostExited(sleepingPid)) {
              if (signal.aborted || closed) break
              await sleep(pollMs)
            }
            if (signal.aborted && !stopRequested.has(runId)) return
          } else {
            for (let waited = 0; isLockHeld(files.lock) && waited < stopGraceMs; waited += pollMs) {
              await sleep(pollMs)
            }
          }
          const run = store.getRun(runId)
          if (!run) return
          let spawned: ReturnType<typeof spawnHost> | undefined
          const resting = asleep.get(runId)
          if (resting && run.state !== 'idle') resting.wake = true
          resting?.hostGone.abort()
          try {
            for (;;) {
              if (resting) await wakeAsked(resting, signal)
              try {
                await untilCanceled(
                  withRunPermissions(store, run, async () => {
                    signal.throwIfAborted()
                    const before = await startRecordCount(path.join(runsDir, runId))
                    signal.throwIfAborted()
                    const env = await prepareReplacement(runId, signal, resting?.inputFrom)
                    signal.throwIfAborted()
                    spawned = spawnHost(path.join(runsDir, runId), env)
                    const host = spawned
                    await waitForStart(runId, before, () => killSpawnedHostGroup(host), signal)
                  }),
                  signal,
                )
                break
              } catch (error) {
                if (!resting || signal.aborted) throw error
                console.error(`couldn’t start Run ${runId}’s agent again; trying later:`, error)
                spawned = undefined
                resting.failures += 1
                resting.retryAt = Date.now() + Math.min(60_000, stopGraceMs * resting.failures)
                const failure = error instanceof Error ? error : new Error(String(error))
                for (const waiter of resting.waiters) waiter.reject(failure)
                resting.waiters.clear()
                const failures = resting.failures
                tellObservers(runId, (observer, failed) =>
                  observer.wakeFailed?.(failed, failures, failure.message),
                )
              }
            }
            if (resting) {
              rmSync(files.asleep, { force: true })
              stirred.add(runId)
              asleep.delete(runId)
              outdated.delete(runId)
              store.setRunAsleep(runId, false)
              for (const waiter of resting.waiters) waiter.resolve()
              tellObservers(runId, (observer, awake) => observer.woke?.(awake))
            }
          } catch (error) {
            if (!signal.aborted) throw error
            if (!stopRequested.has(runId)) return
            if (spawned) killSpawnedHostGroup(spawned)
            const latest = await lastStartRecord(path.join(runsDir, runId))
            if (latest?.permissions !== undefined)
              store.setRunPermissions(runId, latest.permissions)
            commitBatch(
              runId,
              {
                ...batch,
                records: batch.records.filter(({ record }) => record.t === 'exit'),
              },
              true,
              generation,
            )
            return
          } finally {
            replacing.delete(runId)
          }
          awaitingStart = Date.now() + stopGraceMs
        }
        continue
      }
      if (batch.toOffset > offset || hostGone) {
        const finished = commitBatch(runId, batch, hostGone && batch.atEnd, generation)
        offset = batch.toOffset
        if (finished) return
      }
      if (
        !reconciled &&
        batch.atEnd &&
        awaitingStart === undefined &&
        !hostGone &&
        isLockHeld(files.lock)
      ) {
        store.reconcileRunState(runId)
        reconciled = true
      }
      if (batch.atEnd) await sleep(pollMs)
    }
  }

  function heldRead(
    files: ReturnType<typeof runFiles>,
  ): { from: number; toOffset: number; lastOutputAt?: string } | undefined {
    let fd: number | undefined
    try {
      fd = openSync(files.readTo, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const { size } = fstatSync(fd)
      if (!fstatSync(fd).isFile() || size > 1024) return undefined
      const bytes = Buffer.alloc(size)
      readSync(fd, bytes, 0, size, 0)
      const { from, toOffset, lastOutputAt } = JSON.parse(bytes.toString('utf8')) as Record<
        string,
        unknown
      >
      const offset = (value: unknown): value is number =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      if (!offset(from) || !offset(toOffset)) return undefined
      if (toOffset > statSync(files.log).size) return undefined
      return { from, toOffset, ...(typeof lastOutputAt === 'string' && { lastOutputAt }) }
    } catch {
      return undefined
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  function holdRead(runId: string, toOffset: number): void {
    const { readTo } = runFiles(path.join(runsDir, runId))
    const held = {
      from: store.savedReadOffset(runId),
      toOffset,
      lastOutputAt: store.lastOutputAt(runId),
    }
    const temporary = `${readTo}.tmp`
    try {
      rmSync(temporary, { force: true })
      writeFileSync(temporary, JSON.stringify(held), { mode: 0o600, flag: 'wx' })
      renameSync(temporary, readTo)
    } catch (error) {
      console.error(`could not save the read offset of Run ${runId}:`, error)
    }
  }

  function commitBatch(
    runId: string,
    batch: RecordBatch,
    hostGone: boolean,
    generation: Generation,
  ): boolean {
    const agent = agents.get(store.getRun(runId)?.agent ?? 'claude')
    const lines: string[] = []
    let lastAt: string | undefined
    let state: RunState | undefined
    let sessionId: string | undefined
    let authFailed = false
    let authProvider: string | undefined
    let problem: RunProblem | undefined
    let autoMode: AutoModeSignal | undefined
    let boundary = false
    let turnEnded = false
    let turnEndedAt: string | undefined
    let usage: UsageSignal | undefined
    let retrying: boolean | undefined
    let credential: CredentialReport | undefined
    const windows = new Map<string, PlanWindow>()
    const prompts: (PermissionPrompt & { generation: number })[] = []
    const closedPermissions: string[] = []
    const accepted: string[] = []
    let exit: Extract<HostRecord, { t: 'exit' }> | undefined
    let stateAtExit: RunState | undefined
    const startedWith = generation.count
    generation.readTo = batch.toOffset
    if (batch.records.some(({ record }) => record.t === 'out' || record.t === 'err')) {
      heard.set(runId, Date.now())
      stirred.delete(runId)
      options.idle?.heard()
    }
    for (const { record } of batch.records) {
      if (record.t === 'out') {
        lines.push(record.line)
        lastAt = record.at
        const text = agent.acceptedTextFrom(record.line)
        if (text !== undefined) accepted.push(text)
        const lineState = agent.stateFrom(record.line)
        if (lineState === 'idle') {
          turnEnded = true
          turnEndedAt = record.at
        }
        state = lineState ?? state
        sessionId = agent.sessionIdFrom(record.line) ?? sessionId
        problem = agent.problemFrom(record.line) ?? problem
        authFailed ||= agent.authErrorFrom(record.line)
        authProvider = agent.authProviderFrom?.(record.line) ?? authProvider
        autoMode = agent.autoModeFrom(record.line) ?? autoMode
        boundary ||= agent.boundaryFrom(record.line)
        usage = mergeUsage(usage, agent.usageFrom(record.line))
        retrying = agent.retryingFrom(record.line) ?? retrying
        credential ??= agent.credentialFrom(record.line)
        for (const window of agent.planUsageFrom(record.line) ?? [])
          windows.set(window.window, window)
        const prompt = agent.permissionPromptFrom(record.line, (matches) => {
          for (let i = lines.length - 2; i >= 0; i--) {
            const line = lines[i]
            if (line !== undefined && matches(line)) return line
          }
          return output.findLast(runId, (entry) => matches(entry.line))?.line
        })
        if (prompt) {
          prompts.push({
            ...prompt,
            generation: generation.count,
            ...(hidesText(prompt) && { refuse: true }),
          })
        }
        const closed = agent.permissionClosedFrom(record.line)
        if (closed !== undefined) closedPermissions.push(closed)
        generation.sessionSeen ||= agent.sessionContinuedFrom(record.line)
      } else if (record.t === 'err') {
        generation.errors = [...generation.errors, record.line].slice(-errorLinesKept)
      } else if (record.t === 'start') {
        if (record.permissions !== undefined) store.setRunPermissions(runId, record.permissions)
        generation.count += 1
        generation.sessionSeen = false
        generation.errors = []
      } else if (record.t === 'exit') {
        stateAtExit = state
        state = 'finished'
        exit = record
      }
    }
    if (hostGone) state = 'finished'
    const run = store.getRun(runId)
    const outputAtBefore = store.lastOutputAt(runId)
    const stoppedOutside =
      exit?.stopped === true &&
      !stopRequested.has(runId) &&
      (stateAtExit ?? run?.state) === 'working'
    const askable = run?.taskId !== undefined
    const refused =
      state === 'finished' ? [] : prompts.filter((prompt) => !askable || prompt.refuse === true)
    if (refused.length > 0) {
      const lines = refused.flatMap((prompt) =>
        agent
          .permissionReply({ requestId: prompt.requestId, approved: false })
          .map((line) => forGeneration(prompt.generation, line)),
      )
      appendFileSync(
        runFiles(path.join(runsDir, runId)).input,
        lines.map((line) => `${line}\n`).join(''),
        { mode: 0o600 },
      )
    }
    const agentRestarted = startedWith > 0 && generation.count > startedWith
    const asked = askable
      ? prompts.filter((prompt) => prompt.refuse !== true && prompt.generation === generation.count)
      : []
    const ended = state === 'finished' ? ending(runId, exit, generation) : undefined
    const lowestMemory = memoryWatches.get(runId)?.lowest()
    const saved = store.recordRunOutput(runId, {
      ...(asked.length > 0 && { permissionPrompts: asked }),
      ...(closedPermissions.length > 0 && { closedPermissions }),
      ...(agentRestarted && { agentRestarted }),
      ...(autoMode === 'unavailable' && { autoModeUnavailable: true }),
      toOffset: batch.toOffset,
      ...(lines.length > 0 && { output: { ...(lastAt !== undefined && { lastAt }) } }),
      ...(state && { state }),
      ...(sessionId !== undefined && { sessionId }),
      ...(problem !== undefined && { problem }),
      ...(ended && { ending: ended }),
      ...(ended &&
        lowestMemory !== undefined &&
        runKilledForMemory(ended, lowestMemory) && { memoryKilled: { lowestMemory } }),
      ...(retrying !== undefined && { retrying }),
    })
    if (!saved) holdRead(runId, batch.toOffset)
    if (credential) {
      const report = credential
      tellObservers(runId, (observer, run) => observer.credential?.(run, report))
    }
    if (windows.size > 0) {
      const shown = [...windows.values()]
      tellObservers(runId, (observer, run) => observer.planUsage?.(run, shown))
    }
    if (usage && (usage.limited || !authFailed)) {
      const signal = usage
      tellObservers(runId, (observer, run) => observer.usage?.(run, signal))
    }
    if (retrying === true) tellObservers(runId, (observer, run) => observer.retrying?.(run))
    if (autoMode !== undefined) {
      const signal = autoMode
      tellObservers(runId, (observer, run) => observer.autoMode?.(run, signal))
    }
    if (accepted.length > 0) tellAccepted(runId, accepted)
    if (boundary && state !== 'finished') {
      tellObservers(runId, (observer, run) => observer.boundary?.(run))
    }
    if (turnEnded) {
      const at = turnEndedAt
      tellObservers(runId, (observer, run) => observer.turnEnded?.(run, at))
    }
    if (state === 'idle') {
      tellObservers(runId, (observer, run) => observer.settled?.(run))
      if (outdated.has(runId)) void replaceWhenIdle(runId)
    }
    if (authFailed) tell('authFailed', runId, authProvider)
    if (state === 'finished') {
      heard.delete(runId)
      if (stoppedOutside) {
        const at = exit?.at ?? lastAt ?? outputAtBefore
        // Runs that ended before the daemon started are read before any observer is added.
        if ([...observers].some((observer) => observer.stoppedOutside)) {
          tellObservers(runId, (observer, run) => observer.stoppedOutside?.(run, at))
        } else stoppedOutsideUntold.push({ runId, at })
      }
      tell('finished', runId)
    }
    return state === 'finished'
  }

  function ending(
    runId: string,
    exit: Extract<HostRecord, { t: 'exit' }> | undefined,
    generation: Generation,
  ): RunEnding {
    const requested = stopRequested.delete(runId)
    const stopped = exit?.stopped === true || requested
    return {
      how: stopped ? 'stopped' : exit ? 'exited' : 'lost',
      ...(exit?.code !== undefined && exit.code !== null && { code: exit.code }),
      ...(exit?.signal !== undefined && exit.signal !== null && { signal: exit.signal }),
      ...(exit?.error !== undefined && { error: oneLine(exit.error) }),
      errorLines: generation.errors.map(oneLine),
      ...(generation.count > 1 && !generation.sessionSeen && { resumeFailed: true }),
      at: new Date().toISOString(),
    }
  }

  async function replaceWhenIdle(runId: string): Promise<void> {
    const run = store.getRun(runId)
    const signal = launchStops.get(runId)?.signal
    if (
      !signal ||
      signal.aborted ||
      closed ||
      shuttingDown ||
      run?.state !== 'idle' ||
      run.sessionId === undefined
    )
      return
    if (replacing.has(runId) || !outdated.delete(runId)) return
    try {
      const runDir = path.join(runsDir, runId)
      const start = await startRecord(runDir)
      if (!start) return
      const pid = await hostPid(runDir, start)
      if (!(await holdsLock(runFiles(runDir).lock, pid)) || signal.aborted) return
      replacing.add(runId)
      await signalHost(runDir, pid, 'SIGTERM')
    } catch (error) {
      replacing.delete(runId)
      console.error(`couldn’t replace Run ${runId}’s old host:`, error)
    }
  }

  async function prepareReplacement(
    runId: string,
    signal: AbortSignal,
    restingFrom?: number,
  ): Promise<NodeJS.ProcessEnv> {
    signal.throwIfAborted()
    const run = store.getRun(runId)
    if (!run || run.sessionId === undefined) throw new Error('No session to replace')
    const runDir = path.join(runsDir, runId)
    const files = runFiles(runDir)
    const permissions = runPermissions(store, run)
    const env =
      launchEnvs.get(runId) ??
      rememberEnv(
        runId,
        restingFrom === undefined ? await readRunEnv(files.env) : ((await envSource?.(run)) ?? {}),
      )
    signal.throwIfAborted()
    const launch = agents.get(run.agent).launch({
      prompt: '',
      runDir,
      env: runEnv(runId, env),
      resume: run.sessionId,
      ...(run.model !== undefined && !run.usesDefaultModel && { model: run.model }),
      ...(run.effort !== undefined && { effort: run.effort }),
      permissions,
      ...((store.automationDrafts.get(runId) || store.sideChats.forRun(runId)) && {
        tools: chatToolPolicy(run.agent),
      }),
      billing: launchBilling(run.agent),
    })
    const inputSize = await stat(files.input).then(
      (info) => info.size,
      () => 0,
    )
    const inputFrom = Math.min(restingFrom ?? inputSize, inputSize)
    signal.throwIfAborted()
    const sandbox = await launchSandbox(run.agent, run.id, run.taskId, run.cwd, permissions)
    signal.throwIfAborted()
    await writeLaunch(runDir, run.cwd, launch, permissions, sandbox, inputFrom)
    signal.throwIfAborted()
    return launch.env
  }

  for (const run of store.listRuns()) if (run.state !== 'finished') follow(run.id)

  function spawnHost(runDir: string, env: NodeJS.ProcessEnv) {
    const entry = nodeEntry(hostMain, [runDir])
    const host = workCommand(entry.command, entry.args, store.settings().lowPriorityWork)
    const child = spawn(host.command, host.args, {
      detached: true,
      stdio: 'ignore',
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      cwd: runDir,
    })
    child.unref()
    return child
  }

  function killSpawnedHostGroup(host: ReturnType<typeof spawnHost>): void {
    if (host.exitCode === null && host.signalCode === null) killGroup(host.pid)
  }

  async function waitForStart(
    runId: string,
    before: number,
    kill: () => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const runDir = path.join(runsDir, runId)
    try {
      for (let waited = 0; (await startRecordCount(runDir)) === before; waited += pollMs) {
        signal?.throwIfAborted()
        if (waited >= stopGraceMs) {
          await kill()
          throw new Error(
            'The agent did not start; Ted stopped its host and agent before releasing the permission handoff',
          )
        }
        await sleep(pollMs)
      }
      signal?.throwIfAborted()
      const start = await lastStartRecord(runDir)
      if (start?.permissions !== undefined) {
        store.setRunPermissions(runId, start.permissions)
        await store.persisted()
      }
    } catch (error) {
      if (signal?.aborted && !closed) await kill()
      throw error
    }
  }

  function rememberEnv(id: string, env: Record<string, string>): Record<string, string> {
    launchEnvs.set(id, env)
    return env
  }

  function runEnv(id: string, env: Record<string, string>): NodeJS.ProcessEnv {
    if (store.sideChats.forRun(id))
      return Object.fromEntries(
        Object.entries({ ...environment(), ...runTempEnv(id), TED_HOME: home }).filter(
          ([name]) => !/^TED_(RUN|TASK|PLAN|RUN_TOKEN|RUN_CAPABILITY)$/.test(name),
        ),
      )
    return {
      ...environment(),
      ...env,
      ...runTempEnv(id),
      TED_HOME: home,
      TED_RUN: id,
      [runTokenEnv]: tokens.issue(id),
      PATH: environment().PATH,
    }
  }

  function runTempEnv(id: string) {
    const tmp = runFiles(path.join(runsDir, id)).tmp
    return { TMPDIR: tmp, TMP: tmp, TEMP: tmp, CLAUDE_CODE_TMPDIR: tmp }
  }

  async function writeLaunch(
    runDir: string,
    cwd: string,
    launch: AgentLaunch,
    permissions: PermissionMode,
    sandbox: LaunchSandbox | undefined,
    inputFrom?: number,
    promptInput?: { ids: string[]; text: string },
  ): Promise<void> {
    const sideId = path.basename(runDir)
    if (store.sideChats.forRun(sideId)) await sideFolder(home, sideId)
    await makeRunTemp(runDir)
    for (const [name, content] of Object.entries(launch.files)) {
      const file = path.join(runDir, name)
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, content, { mode: 0o600 })
    }
    const launchFile: LaunchFile = {
      launchId: randomUUID(),
      permissions,
      authority: launchAuthority(store),
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd ?? cwd,
      input: launch.input,
      ...(launch.driver !== undefined && { driver: launch.driver }),
      ...(launch.lines !== undefined && { lines: launch.lines }),
      ...(inputFrom !== undefined && { inputFrom }),
      ...(sandbox !== undefined && { sandbox }),
    }
    const file = runFiles(runDir).launch
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(launchFile), { mode: 0o600 })
    await rename(tmp, file)
    if (promptInput?.ids.length) {
      const files = runFiles(runDir)
      await writePromptInput(runDir, {
        forGeneration: (await startRecordCount(runDir)) + 1,
        deliveryIds: promptInput.ids,
        text: promptInput.text,
        outputFrom: await stat(files.log).then(
          (info) => info.size,
          () => 0,
        ),
        line: launch.input,
      })
    }
  }

  function readInput(file: string): Buffer {
    try {
      return readFileSync(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return Buffer.alloc(0)
    }
  }
  function inputRecords(
    runId: string,
    input = readInput(runFiles(path.join(runsDir, runId)).input),
  ): QueuedInput[] {
    const files = runFiles(path.join(runsDir, runId))
    const parse = (bytes: Buffer) =>
      bytes
        .toString('utf8')
        .split('\n')
        .slice(0, -1)
        .flatMap((line) => {
          const record = readQueuedInput(line)
          return record ? [record] : []
        })
    const prompts = new Map<number, QueuedInput>()
    for (const record of parse(readInput(files.promptInputs)))
      prompts.set(record.forGeneration, record)
    return [...prompts.values(), ...parse(input)]
  }
  function inputAccepted(
    runId: string,
    record: QueuedInput,
    records: readonly QueuedInput[],
  ): boolean {
    if (record.permit && !inputConsumed(path.join(runsDir, runId), record.permit)) return false
    const run = store.getRun(runId)
    if (!run) return false
    const siblings = records.filter(
      (r) =>
        r.text === record.text &&
        r.outputFrom === record.outputFrom &&
        (!r.permit || inputConsumed(path.join(runsDir, runId), r.permit)),
    )
    const required = siblings.indexOf(record) + 1
    const { chat } = parsedOutput(output, agents, run)
    return (
      chat
        .entries()
        .filter(
          (entry) =>
            entry.kind === 'user' &&
            (chat.userFrom(entry.key) ?? 0) >= record.outputFrom &&
            entry.text.trim() === record.text.trim(),
        ).length >= required
    )
  }
  async function writePromptInput(runDir: string, record: QueuedInput): Promise<void> {
    const file = runFiles(runDir).promptInputs
    const earlier = readInput(file)
    const fd = openSync(file, 'a', 0o600)
    try {
      if (earlier.length > 0 && earlier.at(-1) !== 10)
        ftruncateSync(fd, earlier.lastIndexOf(10) + 1)
      const buffer = Buffer.from(`${JSON.stringify(record)}\n`)
      for (let offset = 0; offset < buffer.length; )
        offset += writeSync(fd, buffer, offset, buffer.length - offset)
    } finally {
      closeSync(fd)
    }
    await flushToDisk([file])
  }

  // On macOS libuv's fsync is F_FULLFSYNC, which blocks for tens of ms or more under disk load,
  // so flush in the thread pool. Writes stay synchronous so concurrent dispatches can't interleave.
  // A host may consume or a stop may revoke a permit before its flush, so a missing file is fine.
  async function flushToDisk(files: readonly string[]): Promise<void> {
    await Promise.all(
      files.map(async (file) => {
        const handle = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined
          throw error
        })
        if (!handle) return
        try {
          await handle.sync()
        } finally {
          await handle.close()
        }
      }),
    )
  }

  let starts: Promise<unknown> = Promise.resolve()
  function serializeStarts<T>(work: () => T | Promise<T>): Promise<T> {
    const next = starts.then(work)
    starts = next.catch(() => undefined)
    return next
  }

  async function dispatchInput(
    runId: string,
    messages: readonly { id: string; text: string }[],
    steer: boolean,
    canDispatch: (messageId?: string) => boolean,
    options?: DispatchOptions,
  ): Promise<boolean> {
    if (options?.signal?.aborted) return false
    const runDir = path.join(runsDir, runId)
    const run = store.getRun(runId)
    if (!run || run.state === 'finished') throw new Error(`no live Run ${runId}`)
    const resting = asleep.get(runId)
    if (resting) {
      if (!canDispatch()) return false
      if (messages.some(({ id }) => store.isImmediatePhoneMessage(id))) {
        refuseWhileShuttingDown()
        resting.wake = true
        return false
      }
      await wake(runId)
    }
    stirred.add(runId)
    const agent = agents.get(run.agent)
    const files = runFiles(path.join(runsDir, runId))
    let generation = 0
    for (let waited = 0; generation === 0; waited += pollMs) {
      try {
        const read = generations.get(runId)
        generation = (read?.count ?? 0) + startsFrom(files.log, read?.readTo ?? 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (generation > 0) break
      if (waited >= stopGraceMs || store.getRun(runId)?.state === 'finished')
        throw new Error('The Run host did not start')
      if (!canDispatch()) return false
      await sleep(pollMs)
    }
    const lines = new Map<string, string>()
    for (const message of messages) {
      const sent = await forAgent(run.agent, runId, run.taskId, message.text)
      lines.set(
        message.id,
        steer ? agent.steer(message.text, sent) : agent.message(message.text, sent),
      )
    }
    if (!canDispatch()) return false
    const inputBytes = readInput(files.input)
    const input = inputBytes.toString('utf8')
    const records = inputRecords(runId, inputBytes)
    const accepted = (record: QueuedInput) => inputAccepted(runId, record, records)
    const usable = records.filter(
      (record) =>
        accepted(record) ||
        (record.forGeneration === generation &&
          (!record.permit ||
            inputPending(runDir, record.permit) ||
            inputConsumed(runDir, record.permit))),
    )
    const missing = messages.filter(
      (message) =>
        canDispatch(message.id) &&
        !usable.some((record) => record.deliveryIds.includes(message.id)),
    )
    if (missing.length > 0) {
      const outputFrom = statSync(files.log).size
      const permitFiles: string[] = []
      const additions = missing.map((message) => {
        const permit = randomUUID()
        permitFiles.push(grantInput(runDir, permit))
        return {
          forGeneration: generation,
          permit,
          ...(!options?.revocable && { pickup: true as const }),
          deliveryIds: [message.id],
          text: message.text,
          outputFrom,
          line: lines.get(message.id) ?? '',
        }
      })
      const buffer = Buffer.from(
        `${additions.map((record) => JSON.stringify(record)).join('\n')}\n`,
      )
      const fd = openSync(files.input, 'a', 0o600)
      try {
        if (input !== '' && !input.endsWith('\n')) ftruncateSync(fd, inputBytes.lastIndexOf(10) + 1)
        for (let offset = 0; offset < buffer.length; )
          offset += writeSync(fd, buffer, offset, buffer.length - offset)
      } finally {
        closeSync(fd)
      }
      records.push(...additions)
      usable.push(...additions)
      await flushToDisk([...permitFiles, files.input])
    }
    const relevant = usable.filter((record) =>
      record.deliveryIds.some((id) => messages.some((message) => message.id === id)),
    )
    if (relevant.length === 0) return false
    const forwarded = () =>
      relevant.every(
        (record) => accepted(record) || (record.permit && inputConsumed(runDir, record.permit)),
      )
    let told = false
    const tell = () => {
      if (told || !forwarded()) return
      told = true
      options?.forwarded?.()
    }
    for (let waited = 0; !relevant.every(accepted); waited += pollMs) {
      if (options?.revocable) {
        for (const record of relevant) {
          if (record.permit && !record.deliveryIds.every((id) => canDispatch(id)))
            revokeInput(runDir, record.permit)
        }
        if (
          relevant.some(
            (record) =>
              record.permit &&
              !accepted(record) &&
              !inputPending(runDir, record.permit) &&
              !inputConsumed(runDir, record.permit),
          )
        )
          return false
      }
      if (closed || options?.signal?.aborted) return false
      const currentGeneration = generations.get(runId)
      if (
        currentGeneration &&
        currentGeneration.count + startsFrom(files.log, currentGeneration.readTo) > generation
      )
        return dispatchInput(runId, messages, steer, canDispatch, options)
      tell()
      if (store.getRun(runId)?.state === 'finished') throw new RunEndedBeforeInput()
      if (!told && waited >= inputAckMs) {
        if (options?.revocable)
          for (const record of relevant) if (record.permit) revokeInput(runDir, record.permit)
        throw new InputNotPickedUp()
      }
      await sleep(pollMs)
    }
    return true
  }

  async function finishSleep(
    runId: string,
    lock: string,
    pid: number,
    agent: number | undefined,
    gone: AbortSignal,
  ): Promise<void> {
    const started = Date.now()
    const pending = () => !shuttingDown && !gone.aborted && isLockHeld(lock)
    while (Date.now() - started < stopGraceMs && pending()) await sleep(pollMs)
    if (!pending()) return
    const host = `Run ${runId}’s host (PID ${pid})`
    console.warn(oneLine(`${host} still holds its lock after ${Date.now() - started} ms`))
    const confirm = options.sleepHostHoldsLock ?? holdsLock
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
    stirred.add(runId)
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
        }, options.wakeTimeoutMs ?? 20_000)
        gone.addEventListener('abort', ready, { once: true })
      })
    }
    resting.wake = true
  }

  function inputQuiet(runId: string, since: number): boolean {
    try {
      return statSync(runFiles(path.join(runsDir, runId)).input).mtimeMs <= since
    } catch {
      return true
    }
  }

  function maySleep(runId: string, quietSince: number): boolean {
    const run = store.getRun(runId)
    const signal = launchStops.get(runId)?.signal
    return (
      !closed &&
      !shuttingDown &&
      run?.state === 'idle' &&
      run.sessionId !== undefined &&
      signal !== undefined &&
      !signal.aborted &&
      following.has(runId) &&
      !replacing.has(runId) &&
      !outdated.has(runId) &&
      !asleep.has(runId) &&
      !dispatching.has(runId) &&
      !stirred.has(runId) &&
      !stopRequested.has(runId) &&
      store.newWorkHold() === undefined &&
      inputQuiet(runId, quietSince)
    )
  }

  const manager: RunManager = {
    serializeStarts,
    output,
    async start({
      agent: kind,
      onStarting,
      prompt,
      cwd,
      taskId,
      env = {},
      model,
      effort,
      resume,
      id = randomUUID(),
      parentRunId,
      name,
      permissions = 'auto',
      messageIds,
      shared = [],
    }) {
      return serializeStarts(async () => {
        refuseWhileShuttingDown()
        if (!store.settings().enabledAgents.includes(kind)) throw new AgentDisabledError(kind)
        if (taskId && store.getTask(taskId)?.stopped)
          throw new Error('The Task was stopped before this Run could start')
        const agent = agents.get(kind)
        const release = await acquireRunPermissions(store, { taskId })
        let handedOff = false
        try {
          const runDir = path.join(runsDir, id)
          await makeDirectory(runDir, {
            mode: 0o700,
            recursive: store.sideChats.forRun(id) !== undefined,
          })
          permissions = runPermissions(store, { taskId })
          const launch = agent.launch({
            prompt,
            sent: await forAgent(kind, id, taskId, prompt),
            runDir,
            env: runEnv(id, rememberEnv(id, env)),
            ...(resume !== undefined && { resume }),
            ...(model !== undefined && { model }),
            ...(effort !== undefined && { effort }),
            permissions,
            ...((store.automationDrafts.get(id) || store.sideChats.forRun(id)) && {
              tools: chatToolPolicy(kind),
            }),
            billing: launchBilling(kind),
          })
          await writeLaunch(
            runDir,
            cwd,
            launch,
            permissions,
            await launchSandbox(kind, id, taskId, launch.cwd ?? cwd, permissions),
            undefined,
            messageIds && { ids: messageIds, text: prompt },
          )
          await writeFile(runFiles(runDir).env, JSON.stringify(env), { mode: 0o600 })

          refuseWhileShuttingDown()
          if (taskId && store.getTask(taskId)?.stopped)
            throw new Error('The Task was stopped before this Run could start')
          // Record the owner only after admission, so a refused start stays queued.
          onStarting?.()
          const run = store.startRun({
            id,
            agent: agent.kind,
            ...(launch.sessionId !== undefined && { sessionId: launch.sessionId }),
            prompt,
            cwd: launch.cwd ?? cwd,
            ...(taskId !== undefined && { taskId }),
            ...(model !== undefined && { model }),
            ...(effort !== undefined && { effort }),
            ...(parentRunId !== undefined && { parentRunId }),
            ...(name !== undefined && { name }),
            permissions,
            shared: [...(await fixedPromptTexts()), ...shared],
          })
          const host = spawnHost(runDir, launch.env)
          follow(id)
          handedOff = true
          void waitForStart(id, 0, () => {
            killSpawnedHostGroup(host)
          })
            .catch((error: unknown) => {
              console.error('The Run host did not start:', error)
              if (parentRunId === undefined || shuttingDown || closed) return
              try {
                store.failRun(id, error instanceof Error ? error.message : String(error))
              } catch (failError) {
                console.error('Ted could not record that the Run host did not start:', failError)
              }
            })
            .finally(release)
          return run
        } finally {
          if (!handedOff) release()
        }
      })
    },
    async revive(runId, { prompt, env = {}, messageIds, flags, fresh = false }) {
      refuseWhileShuttingDown()
      const run = store.getRun(runId)
      if (run?.state !== 'finished' || following.has(runId)) {
        throw new Error(`Run ${runId} isn't finished`)
      }
      if (
        run.sessionId === undefined &&
        !fresh &&
        store.sideChats.forRun(runId)?.contextSent !== false
      )
        throw new Error(`Run ${runId} has no session to resume`)
      const sessionId = run.sessionId
      const release = await acquireRunPermissions(store, run)
      let handedOff = false
      try {
        const runDir = path.join(runsDir, runId)
        const files = runFiles(runDir)
        for (let waited = 0; isLockHeld(files.lock); waited += pollMs) {
          if (waited >= stopGraceMs) throw new Error(`Run ${runId}'s old host is still running`)
          await sleep(pollMs)
        }
        const permissions = runPermissions(store, run)
        const choice = flags ?? run
        const launch = agents.get(run.agent).launch({
          prompt,
          sent: await forAgent(run.agent, runId, run.taskId, prompt),
          runDir,
          env: runEnv(runId, rememberEnv(runId, env)),
          ...(sessionId !== undefined && { resume: sessionId }),
          ...(choice.model !== undefined && !choice.usesDefaultModel && { model: choice.model }),
          ...(choice.effort !== undefined && { effort: choice.effort }),
          permissions,
          ...((store.automationDrafts.get(runId) || store.sideChats.forRun(runId)) && {
            tools: chatToolPolicy(run.agent),
          }),
          billing: launchBilling(run.agent),
        })
        const inputFrom = await stat(files.input).then(
          (info) => info.size,
          () => 0,
        )
        await writeLaunch(
          runDir,
          run.cwd,
          launch,
          permissions,
          await launchSandbox(run.agent, runId, run.taskId, run.cwd, permissions),
          inputFrom,
          messageIds && { ids: messageIds, text: prompt },
        )
        await writeFile(files.env, JSON.stringify(env), { mode: 0o600 })
        refuseWhileShuttingDown()
        stopRequested.delete(runId)
        const revived = store.reviveRun(runId, flags)
        await store.persisted()
        const before = await startRecordCount(runDir)
        const host = spawnHost(runDir, launch.env)
        follow(runId, { revived: true })
        handedOff = true
        void waitForStart(runId, before, () => {
          killSpawnedHostGroup(host)
        })
          .catch((error: unknown) => console.error('The revived Run host did not start:', error))
          .finally(release)
        return revived
      } finally {
        if (!handedOff) release()
      }
    },
    async restart(runId, flags) {
      refuseWhileShuttingDown()
      const run = store.getRun(runId)
      if (!run || run.state === 'finished' || !following.has(runId)) {
        throw new Error(`Run ${runId} isn't live`)
      }
      if (run.sessionId === undefined) throw new Error(`Run ${runId} has no session to resume`)
      const sessionId = run.sessionId
      const signal = launchStops.get(runId)?.signal
      if (!signal) throw new Error(`Run ${runId} has no live launch controller`)
      signal.throwIfAborted()
      if (asleep.has(runId)) {
        refuseWake()
        const restarted = store.restartRun(runId, flags)
        await wake(runId)
        return store.getRun(runId) ?? restarted
      }
      const runDir = path.join(runsDir, runId)
      const start = await lastStartRecord(runDir)
      if (!start) throw new Error(`Run ${runId}'s host never started`)
      signal.throwIfAborted()
      if (replacing.has(runId)) throw new Error(`Run ${runId}'s host is being replaced`)
      if (start.v < oldestHost) {
        const pid = await hostPid(runDir, start)
        if (!(await holdsLock(runFiles(runDir).lock, pid))) {
          throw new Error(`Run ${runId}'s host is no longer running`)
        }
        const before = await startRecordCount(runDir)
        signal.throwIfAborted()
        const restarted = store.restartRun(runId, flags)
        outdated.delete(runId)
        replacing.add(runId)
        await signalHost(runDir, pid, 'SIGTERM')
        await waitForStart(runId, before, () => killHostGroup(runDir, pid), signal)
        return store.getRun(runId) ?? restarted
      }
      return untilCanceled(
        withRunPermissions(store, run, async () => {
          signal.throwIfAborted()
          const permissions = runPermissions(store, run)
          const launch = agents.get(run.agent).launch({
            prompt: '',
            runDir,
            env: {},
            resume: sessionId,
            ...(flags.model !== undefined && !flags.usesDefaultModel && { model: flags.model }),
            ...(flags.effort !== undefined && { effort: flags.effort }),
            permissions,
            ...((store.automationDrafts.get(runId) || store.sideChats.forRun(runId)) && {
              tools: chatToolPolicy(run.agent),
            }),
            billing: launchBilling(run.agent),
          })
          await writeLaunch(
            runDir,
            run.cwd,
            launch,
            permissions,
            await launchSandbox(run.agent, runId, run.taskId, run.cwd, permissions),
          )
          signal.throwIfAborted()
          const before = await startRecordCount(runDir)
          const pid = await hostPid(runDir, start)
          signal.throwIfAborted()
          const restarted = store.restartRun(runId, flags)
          await signalHost(runDir, pid, 'SIGHUP')
          await waitForStart(runId, before, () => killHostGroup(runDir, pid), signal)
          return store.getRun(runId) ?? restarted
        }),
        signal,
      )
    },
    async sleep(runId, quietSince) {
      if (!maySleep(runId, quietSince)) return false
      const runDir = path.join(runsDir, runId)
      const files = runFiles(runDir)
      const start = await startRecord(runDir)
      if (!start) return false
      const pid = await hostPid(runDir, start)
      const agentPid = (await lastStartRecord(runDir))?.agentPid ?? undefined
      const agent =
        agentPid !== undefined && (await parentOf(agentPid)) === pid ? agentPid : undefined
      if (!(await holdsLock(files.lock, pid)) || !maySleep(runId, quietSince)) return false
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
    },
    asleep: (runId) => asleep.has(runId),
    lastHeard: (runId) => heard.get(runId),
    async dispatch(runId, messages, steer, canDispatch, options) {
      dispatching.set(runId, (dispatching.get(runId) ?? 0) + 1)
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            return await dispatchInput(runId, messages, steer, canDispatch, options)
          } catch (error) {
            if (!(error instanceof InputNotPickedUp) || attempt > inputRetries) throw error
          }
          await sleep(inputRetryMs)
          if (closed || options?.signal?.aborted || !canDispatch()) return false
        }
      } finally {
        const left = (dispatching.get(runId) ?? 1) - 1
        if (left > 0) dispatching.set(runId, left)
        else dispatching.delete(runId)
      }
    },
    retainRevocableInputs(runId, ids) {
      const allowed = new Set(ids)
      for (const record of inputRecords(runId)) {
        if (record.permit && !record.pickup && !record.deliveryIds.every((id) => allowed.has(id)))
          revokeInput(path.join(runsDir, runId), record.permit)
      }
    },
    inputDispatched(runId, messageId) {
      return inputRecords(runId).some((record) => record.deliveryIds.includes(messageId))
    },
    initialInputIds(runId) {
      const prompt = store.getRun(runId) ? store.runPrompt(runId) : undefined
      return inputRecords(runId, Buffer.alloc(0))
        .filter((record) => record.forGeneration === 1 && record.text === prompt)
        .flatMap((record) => record.deliveryIds)
    },
    consumedInputs(runId) {
      const runDir = path.join(runsDir, runId)
      return inputRecords(runId)
        .filter((record) => record.permit && !record.pickup && inputConsumed(runDir, record.permit))
        .flatMap((record) => record.deliveryIds)
    },
    acceptedInputs(runId) {
      const records = inputRecords(runId)
      return records
        .filter((record) => inputAccepted(runId, record, records))
        .flatMap((record) => record.deliveryIds)
    },
    async send(runId, text, files = []) {
      const input = runFiles(path.join(runsDir, runId)).input
      const run = store.getRun(runId)
      if (!run) throw new Error(`no Run ${runId}`)
      const sent = await forAgent(run.agent, runId, run.taskId, text, files)
      await wakeForInput(runId)
      await appendFile(input, `${agents.get(run.agent).message(text, sent)}\n`, {
        mode: 0o600,
      })
    },
    async steer(runId, texts) {
      const run = store.getRun(runId)
      if (!run) throw new Error(`no Run ${runId}`)
      const agent = agents.get(run.agent)
      const sent = await Promise.all(
        texts.map((text) => forAgent(run.agent, runId, run.taskId, text)),
      )
      await wakeForInput(runId)
      await appendFile(
        runFiles(path.join(runsDir, runId)).input,
        texts.map((text, i) => `${agent.steer(text, sent[i])}\n`).join(''),
        { mode: 0o600 },
      )
    },
    async interrupt(runId) {
      const run = store.getRun(runId)
      if (!run) throw new Error(`no Run ${runId}`)
      if (asleep.has(runId)) return
      await appendFile(
        runFiles(path.join(runsDir, runId)).input,
        agents
          .get(run.agent)
          .interrupt()
          .map((line) => `${line}\n`)
          .join(''),
        { mode: 0o600 },
      )
    },
    async answerPermission(runId, generation, reply) {
      const run = store.getRun(runId)
      if (!run) throw new Error(`no Run ${runId}`)
      const lines = agents
        .get(run.agent)
        .permissionReply(reply)
        .map((line) => forGeneration(generation, line))
      await appendFile(
        runFiles(path.join(runsDir, runId)).input,
        lines.map((line) => `${line}\n`).join(''),
        { mode: 0o600 },
      )
    },
    async stop(runId) {
      const done = following.get(runId)
      if (!done) return
      stopRequested.add(runId)
      launchStops
        .get(runId)
        ?.abort(new RequestError(409, 'The Run was stopped; its pending launch was canceled'))
      const runDir = path.join(runsDir, runId)
      const timeout = sleep(stopGraceMs).then(() => 'timeout' as const)
      let start = await startRecord(runDir)
      for (let waited = 0; !start && waited < stopGraceMs; waited += pollMs) {
        await sleep(pollMs)
        start = await startRecord(runDir)
      }
      if (!start) {
        // No host holds the Run: it refused a launch from an earlier daemon, or died first.
        if (!isLockHeld(runFiles(runDir).lock)) return void (await done)
        throw new Error(`Run ${runId}'s host never started`)
      }
      let held = isLockHeld(runFiles(runDir).lock)
      for (let waited = 0; !held && waited < stopGraceMs; waited += pollMs) {
        const ended = await Promise.race([done.then(() => true), sleep(pollMs).then(() => false)])
        if (ended) return
        held = isLockHeld(runFiles(runDir).lock)
      }
      if (!held) return void (await done)
      const pid = await hostPid(runDir, start)
      await signalHost(runDir, pid, 'SIGTERM')
      if ((await Promise.race([done, timeout])) === 'timeout') {
        if (await holdsLock(runFiles(runDir).lock, pid)) {
          signal((await lastStartRecord(runDir))?.agentPid ?? null, 'SIGKILL')
          signal(pid, 'SIGKILL')
        }
        await done
      }
    },
    envSource(source) {
      envSource = source
    },
    observe(observer) {
      observers.add(observer)
      if (!observer.stoppedOutside) return
      for (const { runId, at } of stoppedOutsideUntold.splice(0)) {
        const run = store.getRun(runId)
        if (run) observer.stoppedOutside(run, at)
      }
    },
    environment,
    async stopAll() {
      shuttingDown = true
      const live = [...following.keys()]
      await Promise.all(live.map((runId) => manager.stop(runId)))
      return live.length
    },
    async close() {
      shuttingDown = true
      await revokeLaunchAuthority(store)
      closed = true
      for (const controller of launchStops.values())
        controller.abort(new RequestError(503, 'Ted is shutting down'))
      await Promise.all(following.values())
    },
  }
  return manager
}

async function untilCanceled<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort = () => {}
  const canceled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([work, canceled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function startRecord(
  runDir: string,
): Promise<Extract<HostRecord, { t: 'start' }> | undefined> {
  const handle = await open(runFiles(runDir).log, 'r').catch(() => undefined)
  if (!handle) return undefined
  let head: string
  try {
    const buffer = Buffer.alloc(startRecordBytes)
    const { bytesRead } = await handle.read(buffer, 0, startRecordBytes, 0)
    head = buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
  const end = head.indexOf('\n')
  if (end <= 0) return undefined
  const record = JSON.parse(head.slice(0, end)) as HostRecord
  return record.t === 'start' ? record : undefined
}

async function startRecords(runDir: string): Promise<Extract<HostRecord, { t: 'start' }>[]> {
  const log = await readFile(runFiles(runDir).log, 'utf8').catch(() => '')
  return log
    .split('\n')
    .filter((line) => line.startsWith('{"t":"start"'))
    .map((line) => JSON.parse(line) as Extract<HostRecord, { t: 'start' }>)
}

async function generationBefore(
  log: string,
  offset: number,
  sessionContinuedFrom: (line: string) => boolean,
): Promise<Generation> {
  const generation: Generation = { count: 0, sessionSeen: true, errors: [], readTo: offset }
  if (offset === 0) return generation
  const handle = await open(log, 'r').catch(() => undefined)
  if (!handle) return generation
  let text: string
  try {
    const buffer = Buffer.alloc(offset)
    const { bytesRead } = await handle.read(buffer, 0, offset, 0)
    text = buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
  for (const line of text.split('\n')) {
    if (line === '') continue
    const record = JSON.parse(line) as HostRecord
    if (record.t === 'start') {
      generation.count += 1
      generation.sessionSeen = false
      generation.errors = []
    } else if (record.t === 'out') {
      generation.sessionSeen ||= sessionContinuedFrom(record.line)
    } else if (record.t === 'err') {
      generation.errors = [...generation.errors, record.line].slice(-errorLinesKept)
    }
  }
  return generation
}

function hostExited(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH'
  }
}

async function hostPid(
  runDir: string,
  first: Extract<HostRecord, { t: 'start' }>,
): Promise<number> {
  const written = Number(await readFile(runFiles(runDir).pid, 'utf8').catch(() => ''))
  return Number.isInteger(written) && written > 0 ? written : first.hostPid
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

export async function currentHostPid(runDir: string): Promise<number | undefined> {
  const first = await startRecord(runDir)
  return first && hostPid(runDir, first)
}

interface Generation {
  count: number
  sessionSeen: boolean
  errors: string[]
  readTo: number
}

function startsFrom(log: string, offset: number): number {
  const fd = openSync(log, 'r')
  try {
    const length = fstatSync(fd).size - offset
    if (length <= 0) return 0
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const bytes = readSync(fd, buffer, read, length - read, offset + read)
      if (bytes === 0) break
      read += bytes
    }
    return buffer
      .toString('utf8', 0, read)
      .split('\n')
      .filter((line) => line.startsWith('{"t":"start"')).length
  } finally {
    closeSync(fd)
  }
}

const errorLinesKept = 8

function oneLine(text: string): string {
  const line = redactSecrets(text).replace(/\s+$/, '')
  return line.length > 300 ? `${line.slice(0, 299)}…` : line
}

async function readRunEnv(file: string): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' &&
          (entry[0].toUpperCase().startsWith('TED_') || !isReservedEnvName(entry[0])),
      ),
    )
  } catch {
    return {}
  }
}

const lastStartRecord = async (runDir: string) => (await startRecords(runDir)).at(-1)

const startRecordCount = async (runDir: string) => (await startRecords(runDir)).length

// A saved pid can belong to another process once the host has exited, for example
// after a reboot, so only signal a pid that still holds the Run's host lock.
async function signalHost(runDir: string, pid: number, name: NodeJS.Signals): Promise<void> {
  if (await holdsLock(runFiles(runDir).lock, pid)) signal(pid, name)
}

async function killHostGroup(runDir: string, pid: number): Promise<void> {
  if (await holdsLock(runFiles(runDir).lock, pid)) killGroup(pid)
}

function killGroup(pid: number | undefined): void {
  try {
    signalGroup(pid, 'SIGKILL')
  } catch {}
}

function parentOf(pid: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    try {
      execFile('ps', ['-o', 'ppid=', '-p', String(pid)], (error, stdout) => {
        const parent = Number(stdout.trim())
        resolve(error || !Number.isSafeInteger(parent) || parent <= 0 ? undefined : parent)
      })
    } catch {
      resolve(undefined)
    }
  })
}

function signal(pid: number | null, name: NodeJS.Signals): void {
  try {
    signalProcess(pid, name)
  } catch {}
}

interface RecordBatch {
  records: { offset: number; record: HostRecord }[]
  toOffset: number
  atEnd: boolean
}

async function readRecords(file: string, offset: number): Promise<RecordBatch> {
  const none = { records: [], toOffset: offset, atEnd: true }
  const handle = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!handle) return none
  try {
    const { size } = await handle.stat()
    let length = Math.min(size - offset, batchBytes)
    while (length > 0) {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      const end = buffer.lastIndexOf(10, bytesRead - 1)
      if (end >= 0) return parseRecords(buffer, end, offset, offset + length >= size)
      if (offset + length >= size) break
      length = Math.min(size - offset, length * 2)
    }
    return none
  } finally {
    await handle.close()
  }
}

function parseRecords(buffer: Buffer, end: number, offset: number, atEnd: boolean): RecordBatch {
  const records: RecordBatch['records'] = []
  for (let pos = 0; pos <= end; ) {
    const newline = buffer.indexOf(10, pos)
    records.push({
      offset: offset + pos,
      record: JSON.parse(buffer.toString('utf8', pos, newline)) as HostRecord,
    })
    pos = newline + 1
  }
  return { records, toOffset: offset + end + 1, atEnd }
}

async function writeTedShim(binDir: string, cliPath: string): Promise<void> {
  await mkdir(binDir, { recursive: true })
  const shim = path.join(binDir, 'ted')
  const tmp = `${shim}.${process.pid}.tmp`
  await writeFile(tmp, shellScript(nodeEntry(cliPath), { ELECTRON_RUN_AS_NODE: '1' }), {
    mode: 0o755,
  })
  await rename(tmp, shim)
}
