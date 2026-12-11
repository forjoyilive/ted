import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Run } from '@ted/protocol'
import { afterEach, beforeEach, expect, expectTypeOf, test, vi } from 'vitest'
import { createAgents } from '../src/agents/index.ts'
import { createRunOutput } from '../src/runs/run-output.ts'
import { openStore, type TedStore } from '../src/store/index.ts'
import type { RunsArea } from '../src/store/runs.ts'
import type { TasksArea } from '../src/store/tasks.ts'
import {
  createLeadLifecycle,
  type LeadLifecycleOptions,
  restartedMessage,
} from '../src/tasks/lead-lifecycle.ts'
import { resolveWorkflow } from '../src/workflow/resolve.ts'
import { ManualClock } from './support/manual-clock.ts'

expectTypeOf<TedStore>().toExtend<TasksArea>()
expectTypeOf<TedStore>().toExtend<RunsArea>()

let home: string
let store: TedStore
let taskId: string
const initial = Date.parse('2026-11-11T12:00:00.000Z')
let clock: ManualClock
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'ted-lead-'))
  store = await openStore({ directory: home })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(initial)
  clock = new ManualClock(initial)
  taskId = (await store.createTask({ title: 'Recover this Task', lead: { agent: 'codex' } })).id
  store.startTask({
    taskId,
    stage: 'work',
    branch: 'ted/recover',
    worktree: home,
    entry: { layers: [], order: [] },
    repo: { name: 'widgets', repo: 'acme/widgets', copied: [], skipped: [] },
  })
})
afterEach(async () => {
  vi.useRealTimers()
  await store.close()
  await rm(home, { recursive: true, force: true })
})

test('a failed Lead with a session waits for the queue to revive the same Run', async () => {
  store.startRun({
    id: 'lead',
    agent: 'codex',
    sessionId: 'session',
    prompt: 'Work',
    cwd: home,
    taskId,
  })
  store.recordRunOutput('lead', {
    toOffset: 1,
    state: 'finished',
    ending: { how: 'exited', code: 1, at: new Date().toISOString(), errorLines: [] },
  })
  const { lifecycle } = harness()
  await lifecycle.failed('lead')
  expect(store.latestLeadFailure(taskId)).toMatchObject({ runId: 'lead', recovery: 'resume' })
  expect(lifecycle.reviveCandidates()).toEqual([
    { taskId, factoryId: store.getTask(taskId)?.factoryId, agent: 'codex' },
  ])
  expect(store.getRun('lead')?.state).toBe('finished')
  lifecycle.close()
})

function harness(overrides: Partial<LeadLifecycleOptions> = {}) {
  const revived: string[] = []
  const starts: string[] = []
  const sent: { id: string; text: string }[] = []
  const stopped: string[] = []
  const work: Promise<void>[] = []
  const resolution = { workflow: resolveWorkflow([]), layers: [] }
  const options: LeadLifecycleOptions = {
    store,
    clock,
    agents: createAgents({}),
    stallAfterMs: 1000,
    runs: {
      output: createRunOutput({ home, store }),
      async start(input) {
        const id = `fresh-${starts.length}`
        starts.push(id)
        return store.startRun({ ...input, id })
      },
      async revive(id, input) {
        revived.push(id)
        return store.reviveRun(id, input.flags)
      },
      async restart(id, flags) {
        return store.restartRun(id, flags)
      },
      async send(id, text) {
        sent.push({ id, text })
      },
      async dispatch(id, messages, _steer, canDispatch) {
        if (!canDispatch()) return false
        sent.push(...messages.map(({ text }) => ({ id, text })))
        return true
      },
      acceptedInputs: () => [],
      lastHeard: () => undefined,
      stop: async (id) => {
        stopped.push(id)
      },
      interrupt: async (id) => {
        store.recordRunOutput(id, { toOffset: store.runReadOffset(id) + 1, state: 'idle' })
      },
    },
    health: {
      ready: async () => true,
      check: async (kinds = []) =>
        kinds.map((agent) => ({
          agent,
          state: 'ready',
          minimumVersion: '0',
          pausedRuns: 0,
          checkedAt: new Date().toISOString(),
        })),
      limited: () => {},
    },
    local: async () => {},
    beforeLeadStart: async () => undefined,
    afterLeadStart: () => {},
    workflow: async () => resolution,
    entries: () => [
      { name: 'widgets', repo: 'acme/widgets', cloneUrl: '', primary: true, env: {}, copy: [] },
    ],
    defaultLead: () => ({ agent: 'codex' }),
    context: async (_task, current, _resolution, report, intent) => ({
      prompt: [current.description, intent.pickUp, report].filter(Boolean).join('\n'),
      cwd: home,
      waiting: { comments: [], answers: [] },
      overnight: false,
    }),
    appEnv: async () => ({}),
    protectComments: () => {},
    launched: () => {},
    deliver: async () => {},
    editedSince: () => [],
    freshRunNote: () => store.latestBrief(taskId)?.text ?? 'Pick up this Task',
    agentChangeNote: async (_task, run, agent, unread) =>
      [`Switched from ${run.agent} to ${agent}`, ...unread.map((m) => m.text)].join('\n'),
    failedSetupReports: async () => [],
    setUp: async (task, steps) => {
      for (const { repo, setup } of steps) {
        store.worktreeSetupStarted(task.id, repo.name, setup)
        store.worktreeSetupFinished(task.id, repo.name, { outcome: 'passed' })
      }
      return []
    },
    setUpAdded: async () => ({}),
    hold: () => () => {},
    stopRequested: () => false,
    wake: () => {},
    background: (_what, operation) => {
      work.push(operation())
    },
    recover: (_taskId, _what, operation) => {
      work.push(operation())
    },
    hasAnswerText: (comment) => comment.answer !== undefined,
    refreshSteering: async () => {},
    memoryFreed: async () => true,
    ...overrides,
  }
  const lifecycle = createLeadLifecycle(options)
  return { lifecycle, revived, starts, sent, stopped, work, resolution, runs: options.runs }
}

function startLead(id = 'lead', sessionId: string | false = 'session'): Run {
  return store.startRun({
    id,
    agent: 'codex',
    ...(sessionId !== false && { sessionId }),
    prompt: 'Work',
    cwd: home,
    taskId,
  })
}
function finishLead(id = 'lead', resumeFailed = false): Run {
  store.recordRunOutput(id, {
    toOffset: store.runReadOffset(id) + 1,
    state: 'finished',
    ending: {
      how: 'exited',
      code: 1,
      at: new Date().toISOString(),
      errorLines: [],
      ...(resumeFailed && { resumeFailed }),
    },
  })
  const run = store.getRun(id)
  if (!run) throw new Error('missing Run')
  return run
}
function stopLead(id: string): void {
  store.recordRunOutput(id, {
    toOffset: store.runReadOffset(id) + 1,
    state: 'finished',
    ending: { how: 'stopped', at: new Date().toISOString(), errorLines: [] },
  })
}
function killForMemory(id = 'lead', lowestMemory = 0.04): void {
  store.recordRunOutput(id, {
    toOffset: store.runReadOffset(id) + 1,
    state: 'finished',
    ending: { how: 'exited', signal: 'SIGKILL', at: new Date().toISOString(), errorLines: [] },
    memoryKilled: { lowestMemory },
  })
}
function advance(ms: number): void {
  vi.setSystemTime(clock.now() + ms)
  clock.advance(ms)
}

test('the selected revival keeps the Run and applies pending messages and flags', async () => {
  startLead()
  finishLead()
  store.holdLeadMessage(taskId, 'Use the approved approach')
  store.setTaskLead(taskId, { agent: 'codex', model: 'new-model', effort: 'high' })
  const { lifecycle, revived, runs } = harness()
  const revive = vi.spyOn(runs, 'revive')
  await lifecycle.failed('lead')
  advance(1)
  await lifecycle.beginRevive(taskId)
  expect(revived).toEqual(['lead'])
  expect(store.getRun('lead')).toMatchObject({
    state: 'working',
    model: 'new-model',
    effort: 'high',
  })
  expect(revive.mock.calls[0]?.[1]).toMatchObject({
    env: { TED_TASK: store.getTask(taskId)?.displayId },
  })
  expect(revive.mock.calls[0]?.[1].prompt).toContain('Use the approved approach')
  expect(lifecycle.reviveCandidates()).toEqual([])
  lifecycle.close()
})

test('incorporation refreshes launch settings and the brief before delivery and fresh Checks', async () => {
  const order: string[] = []
  const refreshed = {
    workflow: resolveWorkflow([]),
    layers: [],
  }
  refreshed.workflow.settings.permissions = 'bypass'
  const { lifecycle, runs } = harness({
    local: async () => {
      order.push('local')
    },
    beforeLeadStart: async () => {
      order.push('incorporate')
      store.writeBrief({ taskId, text: 'Repair incorporated; fresh Checks required.' })
      return refreshed
    },
    defaultLead: (settings) => {
      expect(settings).toBe(refreshed.workflow.settings)
      return { agent: 'codex', model: 'refreshed-default' }
    },
    context: async (_task, current, resolution) => {
      order.push('context')
      expect(resolution).toBe(refreshed)
      return {
        prompt: store.latestBrief(current.id)?.text ?? '',
        cwd: home,
        waiting: { comments: [], answers: [] },
        overnight: false,
      }
    },
    launched: () => {
      order.push('launched')
    },
    deliver: async () => {
      order.push('delivered')
    },
    afterLeadStart: () => {
      order.push('checks')
    },
  })
  const start = vi.spyOn(runs, 'start')
  await lifecycle.prepare(taskId, { kind: 'existing' })
  expect(start.mock.calls[0]?.[0]).toMatchObject({
    permissions: 'bypass',
    prompt: 'Repair incorporated; fresh Checks required.',
  })
  expect(order).toEqual(['local', 'incorporate', 'context', 'launched', 'delivered', 'checks'])
  lifecycle.close()
})

test('duplicate and concurrent reports record one failure, and a second crash asks the user', async () => {
  startLead()
  finishLead()
  const { lifecycle } = harness()
  await Promise.all([lifecycle.failed('lead'), lifecycle.failed('lead')])
  await lifecycle.failed('lead')
  expect(store.failureHistory(taskId, clock.now()).sinceFirst).toHaveLength(1)
  advance(1)
  await lifecycle.beginRevive(taskId)
  advance(1)
  finishLead()
  await lifecycle.failed('lead')
  expect(store.getTask(taskId)?.status?.kind).toBe('failed')
  expect(store.listComments(taskId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        title: 'The Task Lead stopped twice in 30 minutes',
        choices: ['Retry'],
      }),
    ]),
  )
  expect(lifecycle.reviveCandidates()).toEqual([])
  lifecycle.close()
})

test('a Run without a session queues a fresh Lead with the Task brief', async () => {
  startLead('lead', false)
  finishLead()
  store.writeBrief({ taskId, text: '## Goal\nKeep my committed work' })
  const { lifecycle, starts, runs } = harness()
  const start = vi.spyOn(runs, 'start')
  await lifecycle.failed('lead')
  expect(store.latestLeadFailure(taskId)).toMatchObject({ recovery: 'fresh' })
  expect(store.queue().map((q) => q.id)).toContain(taskId)
  expect(starts).toEqual([])
  advance(1)
  await lifecycle.prepare(taskId, { kind: 'existing' })
  expect(start.mock.calls[0]?.[0].prompt).toContain('Keep my committed work')
  expect(store.getTask(taskId)?.leadRunId).toBe('fresh-0')
  lifecycle.close()
})

test('a resume that never started falls back to a fresh Run without counting another crash', async () => {
  startLead()
  finishLead()
  const { lifecycle, runs } = harness()
  await lifecycle.failed('lead')
  vi.spyOn(runs, 'revive').mockRejectedValueOnce(new Error('resume unavailable'))
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  await lifecycle.beginRevive(taskId)
  expect(store.latestLeadFailure(taskId)).toMatchObject({ recovery: 'fresh', resumeFailed: true })
  expect(store.failureHistory(taskId, clock.now()).recent).toHaveLength(1)
  expect(store.queue().map((q) => q.id)).toContain(taskId)
  error.mockRestore()
  lifecycle.close()
})

test('a failed resumed process falls back to fresh even with an earlier crash', async () => {
  startLead()
  finishLead()
  const { lifecycle } = harness()
  await lifecycle.failed('lead')
  advance(1)
  await lifecycle.beginRevive(taskId)
  advance(1)
  finishLead('lead', true)
  await lifecycle.failed('lead')
  expect(store.latestLeadFailure(taskId)).toMatchObject({ recovery: 'fresh', resumeFailed: true })
  expect(store.getTask(taskId)?.status?.kind).not.toBe('failed')
  lifecycle.close()
})

test.each(['stale', 'archived', 'stopped', 'queued', 'held', 'stopping', 'sub-agent'] as const)(
  '%s Run endings do not trigger recovery',
  async (kind) => {
    startLead()
    if (kind === 'sub-agent')
      store.startRun({
        id: 'child',
        agent: 'codex',
        taskId,
        parentRunId: 'lead',
        prompt: 'Help',
        cwd: home,
      })
    finishLead(kind === 'sub-agent' ? 'child' : 'lead')
    if (kind === 'stale') {
      advance(1)
      startLead('new-lead')
    }
    if (kind === 'archived') store.archiveTask(taskId)
    if (kind === 'stopped') store.stopTask(taskId, { runs: 1, why: 'human' })
    if (kind === 'queued') store.resumeTask(taskId, { waitForBlockers: false })
    if (kind === 'held') store.holdTaskRun({ taskId, agent: 'codex', sessionId: 'session' })
    const { lifecycle } = harness({ stopRequested: () => kind === 'stopping' })
    await lifecycle.failed(kind === 'sub-agent' ? 'child' : 'lead')
    expect(store.latestLeadFailure(taskId)).toBeUndefined()
    expect(lifecycle.reviveCandidates()).toEqual([])
    lifecycle.close()
  },
)

test('startup reconstructs a pending revival from the store and drops it when the Task stops', async () => {
  startLead()
  finishLead()
  const first = harness()
  await first.lifecycle.failed('lead')
  first.lifecycle.close()
  await store.close()
  store = await openStore({ directory: home })
  const { lifecycle } = harness()
  lifecycle.recoverStartup()
  expect(lifecycle.reviveCandidates().map((candidate) => candidate.taskId)).toEqual([taskId])
  store.stopTask(taskId, { runs: 1, why: 'human' })
  expect(lifecycle.reviveCandidates()).toEqual([])
  lifecycle.close()
  expect(clock.pending).toEqual([])
})

test.each(['stopped', 'archived', 'revived'] as const)(
  'the recovery snapshot includes held work and excludes %s recovery',
  async (ending) => {
    startLead()
    finishLead()
    const { lifecycle } = harness()
    await lifecycle.failed('lead')
    store.pauseAgent('codex', 'offline')
    store.holdWhenBusy({
      cpuInUse: 0.95,
      cpuHeld: true,
      since: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-01-01T00:00:00.000Z',
    })
    store.holdNewWork('disk full')
    expect(lifecycle.pendingRecoveryTaskIds()).toEqual([taskId])

    if (ending === 'stopped') store.stopTask(taskId, { runs: 1, why: 'human' })
    if (ending === 'archived') store.archiveTask(taskId)
    if (ending === 'revived') {
      store.pauseAgent('codex', undefined)
      store.holdWhenBusy(undefined)
      store.holdNewWork(undefined)
      await lifecycle.beginRevive(taskId)
    }
    expect(lifecycle.pendingRecoveryTaskIds()).toEqual([])
    lifecycle.close()
  },
)

test('startup discovers an unrecorded crash', async () => {
  startLead()
  finishLead()
  const { lifecycle, work } = harness()
  lifecycle.recoverStartup()
  await Promise.all(work)
  expect(store.latestLeadFailure(taskId)?.recovery).toBe('resume')
  lifecycle.close()
})

test('health readiness during an interrupted turn waits for settlement before continuing', async () => {
  const run = startLead()
  const { lifecycle, sent } = harness()
  lifecycle.authFailed(run)
  lifecycle.ready('codex')
  expect(sent).toEqual([])
  store.recordRunOutput(run.id, { toOffset: 1, state: 'idle' })
  const idle = store.getRun(run.id)
  if (!idle) throw new Error('missing Run')
  lifecycle.settled(idle)
  expect(sent.map(({ id }) => id)).toEqual(['lead'])
  lifecycle.ready('codex')
  expect(sent).toHaveLength(1)
  lifecycle.close()
})

test('offline interruptions can be probed once without resuming other agent kinds', async () => {
  startLead()
  const { lifecycle, sent } = harness()
  lifecycle.offline('codex')
  expect(lifecycle.probe('claude')).toBeUndefined()
  expect(lifecycle.probe('codex')).toBe('lead')
  expect(lifecycle.probe('codex')).toBeUndefined()
  expect(sent.map(({ id }) => id)).toEqual(['lead'])
  lifecycle.close()
})

test('silence excludes health pauses and stops a Lead once after the fresh interval', async () => {
  startLead()
  const { lifecycle, stopped } = harness()
  lifecycle.recoverStartup()
  advance(750)
  expect(stopped).toEqual([])
  store.pauseAgent('codex', 'offline')
  advance(2000)
  expect(stopped).toEqual([])
  store.pauseAgent('codex', undefined)
  advance(750)
  expect(stopped).toEqual([])
  advance(250)
  expect(stopped).toEqual(['lead'])
  advance(2000)
  expect(stopped).toEqual(['lead'])
  lifecycle.close()
})

test('an answer arriving during restart waits for admission and wakes the queue afterward', async () => {
  startLead()
  store.setTaskLead(taskId, { agent: 'codex', model: 'new-model', effort: 'high' })
  store.holdLeadMessage(taskId, 'Start Design')
  let admitted = false
  const wake = vi.fn()
  const { lifecycle, runs, sent } = harness({
    wake,
    mayContinue: () =>
      admitted ||
      !store.getTask(taskId)?.pendingLeadMessages.some((message) => message.waitForSlot),
  })
  let finish: (() => void) | undefined
  const restarted = new Promise<void>((resolve) => {
    finish = resolve
  })
  const restart = vi.spyOn(runs, 'restart').mockImplementation(async (id, flags) => {
    expect(store.getTask(taskId)?.leadRestartPending).toBe(true)
    await restarted
    return store.restartRun(id, flags)
  })
  const dispatch = runs.dispatch
  vi.spyOn(runs, 'dispatch').mockImplementation(async (...args) => {
    expect(store.getTask(taskId)?.leadRestartPending).toBe(false)
    return dispatch(...args)
  })
  await lifecycle.applyLead(taskId, { restart: true })
  expect(restart).not.toHaveBeenCalled()
  store.recordRunOutput('lead', { toOffset: 1, state: 'idle' })
  const applying = lifecycle.applyLead(taskId)
  await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
  expect(sent).toEqual([])
  store.holdLeadMessage(taskId, 'The user answered', true)
  await lifecycle.applyLead(taskId)
  expect(lifecycle.applying(taskId)).toBe(true)
  expect(restart).toHaveBeenCalledTimes(1)
  if (!finish) throw new Error('restart did not start')
  finish()
  await applying
  expect(store.getRun('lead')).toMatchObject({ model: 'new-model', effort: 'high' })
  expect(restart).toHaveBeenCalledTimes(1)
  expect(sent).toEqual([])
  expect(lifecycle.applying(taskId)).toBe(false)
  expect(wake).toHaveBeenCalledTimes(1)
  admitted = true
  await lifecycle.applyLead(taskId)
  expect(sent.map(({ text }) => text)).toEqual(['Start Design', 'The user answered'])
  expect(store.getTask(taskId)).toMatchObject({
    pendingLeadMessages: [],
    leadRestartPending: false,
  })
  lifecycle.close()
})

test('a saved Task Lead change waits for Restart now, which interrupts a working turn', async () => {
  startLead()
  store.recordRunOutput('lead', { toOffset: 1, state: 'idle' })
  store.setTaskLead(taskId, { agent: 'codex', model: 'new-model', effort: 'high' })
  store.holdLeadMessage(taskId, 'The user answered')
  const { lifecycle, runs, sent } = harness()
  const restart = vi.spyOn(runs, 'restart')
  await lifecycle.applyLead(taskId)
  expect(restart).not.toHaveBeenCalled()
  expect(sent.map(({ text }) => text)).toEqual(['The user answered'])
  store.recordRunOutput('lead', { toOffset: 2, state: 'working' })
  await lifecycle.restartNow(taskId)
  expect(restart).toHaveBeenCalledTimes(1)
  expect(store.getRun('lead')).toMatchObject({ model: 'new-model', effort: 'high' })
  expect(sent.at(-1)?.text).toBe(restartedMessage)
  await expect(lifecycle.restartNow(taskId)).rejects.toThrow('already uses these settings')
  lifecycle.close()
})

test('a saved Agent that is turned off doesn’t hold messages for the running Task Lead', async () => {
  startLead()
  store.recordRunOutput('lead', { toOffset: 1, state: 'idle' })
  store.setTaskLead(taskId, { agent: 'claude' })
  store.updateSettings({ enabledAgents: ['codex'] })
  store.holdLeadMessage(taskId, 'The user answered')
  const { lifecycle, sent, starts } = harness()
  await lifecycle.applyLead(taskId)
  expect(sent.map(({ text }) => text)).toEqual(['The user answered'])
  expect(starts).toEqual([])
  await expect(lifecycle.restartNow(taskId)).rejects.toThrow('claude is off')
  lifecycle.close()
})

test('Restart now after an Agent change starts a new Run with the carried conversation', async () => {
  startLead()
  store.recordRunOutput('lead', { toOffset: 1, state: 'idle' })
  store.setTaskLead(taskId, { agent: 'claude' })
  store.queueRunMessage({ runId: 'lead', text: 'Also check the empty state' })
  const { lifecycle, starts, stopped } = harness()
  await lifecycle.applyLead(taskId)
  expect(starts).toEqual([])
  advance(1000)
  await lifecycle.restartNow(taskId)
  expect(stopped).toEqual(['lead'])
  expect(store.getRun('fresh-0')).toMatchObject({ agent: 'claude' })
  expect(store.runPrompt('fresh-0')).toContain('Switched from codex to claude')
  expect(store.runPrompt('fresh-0')).toContain('Also check the empty state')
  expect(store.runMessages('lead').filter((m) => m.queued)).toEqual([])
  lifecycle.close()
})

test('an Agent switch keeps the old Run until the new agent is ready', async () => {
  startLead()
  store.recordRunOutput('lead', { toOffset: 1, state: 'idle' })
  store.setTaskLead(taskId, { agent: 'claude' })
  store.queueRunMessage({ runId: 'lead', text: 'Keep me' })
  let ready = false
  const { lifecycle, starts, stopped, work } = harness({
    health: {
      ready: async () => ready,
      check: async () => [],
      limited: () => {},
    },
  })
  advance(1000)
  await expect(lifecycle.restartNow(taskId)).rejects.toThrow('Claude isn’t ready')
  store.setLeadRestartPending(taskId, true)
  await lifecycle.applyLead(taskId)
  expect(stopped).toEqual([])
  expect(starts).toEqual([])
  expect(store.runMessages('lead').filter((m) => m.queued)).toHaveLength(1)
  ready = true
  lifecycle.ready('claude')
  await Promise.all(work)
  expect(stopped).toEqual(['lead'])
  expect(store.runPrompt('fresh-0')).toContain('Keep me')
  lifecycle.close()
})

test('a replacement held after the old Run stopped starts later with its pick-up note and unread messages', async () => {
  startLead()
  store.recordRunOutput('lead', { toOffset: 1, state: 'idle' })
  store.setTaskLead(taskId, { agent: 'claude' })
  store.queueRunMessage({ runId: 'lead', text: 'Keep me' })
  let ready = true
  const { lifecycle, runs, starts, stopped, work } = harness({
    health: { ready: async () => ready, check: async () => [], limited: () => {} },
  })
  runs.stop = async (id) => {
    stopped.push(id)
    stopLead(id)
    ready = false
  }
  advance(1000)
  await lifecycle.restartNow(taskId)
  await Promise.all(work)
  expect(stopped).toEqual(['lead'])
  expect(starts).toEqual([])
  expect(store.heldRuns()).toMatchObject([
    { taskId, agent: 'claude', pickUp: expect.stringContaining('Switched from codex to claude') },
  ])
  expect(store.runMessages('lead').filter((m) => m.queued)).toHaveLength(1)

  store.setTaskLead(taskId, { agent: 'codex' })
  ready = true
  await lifecycle.resume(taskId)
  await Promise.all(work)
  expect(store.getRun('fresh-0')).toMatchObject({ agent: 'codex' })
  expect(store.runPrompt('fresh-0')).toContain('Switched from codex to claude')
  expect(store.runPrompt('fresh-0')).toContain('Keep me')
  expect(store.runMessages('lead').filter((m) => m.queued)).toEqual([])
  expect(store.heldRuns()).toEqual([])
  lifecycle.close()
})

test('Restart from the brief queues a fresh Run when the launch fails after the old Run stopped', async () => {
  startLead()
  store.recordRunOutput('lead', { toOffset: 1, state: 'idle' })
  let woken = 0
  const asked: string[] = []
  const { lifecycle, runs, stopped, work } = harness({ wake: () => woken++ })
  runs.stop = async (id) => {
    stopped.push(id)
    stopLead(id)
  }
  runs.start = async () => {
    throw new Error('The Run host did not start')
  }
  const failed = { askAgain: () => asked.push('asked'), waitsForBlockers: () => false }
  await expect(
    lifecycle.restartFromBrief(
      taskId,
      async () => 'Picking up after getting stuck',
      () => {},
      failed,
    ),
  ).rejects.toThrow('The Run host did not start')
  await Promise.all(work)
  expect(stopped).toEqual(['lead'])
  expect(asked).toEqual([])
  expect(store.queue().map((q) => q.id)).toContain(taskId)
  expect(woken).toBeGreaterThan(0)
  lifecycle.close()
})

test('an answered Task keeps its durable message until the queue admits it', async () => {
  startLead()
  store.recordRunOutput('lead', { toOffset: 1, state: 'idle' })
  store.holdLeadMessage(taskId, 'The user answered the question', true)
  let admitted = false
  const { lifecycle, sent } = harness({ mayContinue: () => admitted })
  await lifecycle.applyLead(taskId)
  expect(sent).toEqual([])
  expect(store.tasksWithQueuedContinuations()).toEqual([taskId])
  expect(store.getTask(taskId)?.pendingLeadMessages).toMatchObject([
    { text: 'The user answered the question', waitForSlot: true },
  ])
  admitted = true
  await lifecycle.applyLead(taskId)
  expect(sent.map(({ text }) => text)).toEqual(['The user answered the question'])
  expect(store.tasksWithQueuedContinuations()).toEqual([])
  lifecycle.close()
})

test('normal stops are not crash recovery during startup', async () => {
  startLead()
  store.recordRunOutput('lead', {
    toOffset: 1,
    state: 'finished',
    ending: { how: 'stopped', at: new Date().toISOString(), errorLines: [] },
  })
  const { lifecycle, work } = harness()
  lifecycle.recoverStartup()
  await Promise.all(work)
  expect(store.latestLeadFailure(taskId)).toBeUndefined()
  lifecycle.close()
})

test('existing worktrees rerun their recorded setup and environment before launch', async () => {
  const task = store.getTask(taskId)
  const repo = task?.repos[0]
  if (!task || !repo) throw new Error('missing worktree')
  store.worktreeSetupStarted(taskId, repo.name, {
    command: 'original-setup',
    timeoutMs: 1234,
    env: { SOURCE: 'recorded' },
  })
  const { lifecycle, runs } = harness()
  const start = vi.spyOn(runs, 'start')
  await lifecycle.prepare(taskId, { kind: 'existing' })
  expect(store.getTask(taskId)?.repos[0]?.setup).toMatchObject({
    command: 'original-setup',
    state: 'passed',
  })
  expect(start.mock.calls[0]?.[0].env).toMatchObject({ SOURCE: 'recorded' })
  lifecycle.close()
})

test.each(['created', 'restored'] as const)(
  '%s worktrees use the selected repo setup, then launch one Lead',
  async (kind) => {
    const { lifecycle, resolution, runs, starts } = harness()
    const start = vi.spyOn(runs, 'start')
    await lifecycle.prepare(taskId, {
      kind,
      resolution,
      entries: [
        {
          name: 'renamed',
          repo: 'ACME/widgets',
          cloneUrl: '',
          primary: true,
          env: { SOURCE: 'selected' },
          copy: [],
          setup: { run: 'selected-setup', timeoutMs: 1000 },
        },
      ],
    })
    expect(store.getTask(taskId)?.repos[0]?.setup).toMatchObject({
      command: 'selected-setup',
      state: 'passed',
    })
    expect(start.mock.calls[0]?.[0].env).toMatchObject({ SOURCE: 'selected' })
    expect(starts).toHaveLength(1)
    lifecycle.close()
  },
)

test('an added repo reports setup to the existing Lead without launching another', async () => {
  startLead()
  const repo = store.getTask(taskId)?.repos[0]
  if (!repo) throw new Error('missing repo')
  const { lifecycle, sent, starts } = harness()
  await lifecycle.prepare(taskId, {
    kind: 'added',
    step: { repo, setup: { command: 'added-setup', timeoutMs: 1000, env: {} } },
    tellLead: true,
  })
  expect(starts).toEqual([])
  expect(sent).toMatchObject([{ id: 'lead', text: expect.stringContaining('added-setup') }])
  lifecycle.close()
})

test('held sessions keep the original setup environment and resume session', async () => {
  startLead()
  finishLead()
  store.holdTaskRun({ taskId, agent: 'codex', sessionId: 'held-session' })
  const repo = store.getTask(taskId)?.repos[0]
  if (!repo) throw new Error('missing repo')
  store.worktreeSetupStarted(taskId, repo.name, {
    command: 'original-setup',
    timeoutMs: 1000,
    env: { SOURCE: 'recorded' },
  })
  const { lifecycle, runs } = harness()
  const start = vi.spyOn(runs, 'start')
  await lifecycle.resume(taskId)
  expect(start.mock.calls[0]?.[0]).toMatchObject({
    resume: 'held-session',
    env: { SOURCE: 'recorded' },
  })
  expect(store.heldRuns()).toEqual([])
  lifecycle.close()
})

test('an unhealthy launch keeps its session held without starting work', async () => {
  const { lifecycle, starts } = harness({
    health: { ready: async () => false, check: async () => [], limited: () => {} },
  })
  await lifecycle.prepare(taskId, { kind: 'existing' })
  expect(starts).toEqual([])
  expect(store.heldRuns()).toMatchObject([{ taskId, agent: 'codex' }])
  lifecycle.close()
})

test('preparation waits for setup completion before starting its Lead', async () => {
  let finish: ((reports: string[] | undefined) => void) | undefined
  const setup = new Promise<string[] | undefined>((resolve) => {
    finish = resolve
  })
  let requested = false
  const { lifecycle, resolution, starts } = harness({
    setUp: async () => {
      requested = true
      return setup
    },
  })
  const preparing = lifecycle.prepare(taskId, {
    kind: 'created',
    resolution,
    entries: [
      {
        name: 'widgets',
        repo: 'acme/widgets',
        cloneUrl: '',
        primary: true,
        env: {},
        copy: [],
        setup: { run: 'prepare-dependencies', timeoutMs: 1000 },
      },
    ],
  })
  await Promise.resolve()
  expect(starts).toEqual([])
  expect(requested).toBe(true)
  if (!finish) throw new Error('setup did not start')
  finish([])
  await preparing
  expect(starts).toHaveLength(1)
  lifecycle.close()
})

test('interrupted setup releases its slot without launching a Lead', async () => {
  let held = 0
  const { lifecycle, resolution, starts } = harness({
    setUp: async () => undefined,
    hold: () => {
      held++
      return () => {
        held--
      }
    },
  })
  await lifecycle.prepare(taskId, {
    kind: 'created',
    resolution,
    entries: [
      {
        name: 'widgets',
        repo: 'acme/widgets',
        cloneUrl: '',
        primary: true,
        env: {},
        copy: [],
        setup: { run: 'prepare-dependencies', timeoutMs: 1000 },
      },
    ],
  })
  expect(starts).toEqual([])
  expect(held).toBe(0)
  lifecycle.close()
})

test('a Task Lead killed for lack of memory names memory, resumes once memory frees up and never counts toward Failed', async () => {
  let free = (_freed: boolean) => {}
  const freed = new Promise<boolean>((resolve) => {
    free = resolve
  })
  const { lifecycle, work } = harness({ memoryFreed: () => freed })
  startLead()
  finishLead()
  await lifecycle.failed('lead')
  advance(1)
  await lifecycle.beginRevive(taskId)
  advance(1)
  killForMemory()
  await lifecycle.failed('lead')
  expect(store.latestLeadFailure(taskId)).toMatchObject({
    runId: 'lead',
    recovery: 'resume',
    reason: 'was stopped because this computer ran out of memory',
  })
  expect(lifecycle.reviveCandidates()).toEqual([])

  let freeAfterRestart = (_freed: boolean) => {}
  const restarted = harness({
    memoryFreed: () =>
      new Promise<boolean>((resolve) => {
        freeAfterRestart = resolve
      }),
  })
  restarted.lifecycle.recoverStartup()
  expect(restarted.lifecycle.reviveCandidates()).toEqual([])
  freeAfterRestart(true)
  await Promise.all(restarted.work)
  expect(restarted.lifecycle.reviveCandidates()).toMatchObject([{ taskId }])
  restarted.lifecycle.close()

  free(true)
  await Promise.all(work)
  expect(lifecycle.reviveCandidates()).toMatchObject([{ taskId }])
  advance(1)
  await lifecycle.beginRevive(taskId)
  advance(1)
  finishLead()
  await lifecycle.failed('lead')
  expect(store.latestLeadFailure(taskId)).toMatchObject({ recovery: 'failed' })
  expect(store.failureHistory(taskId, clock.now()).recent).toHaveLength(2)
  lifecycle.close()
})
