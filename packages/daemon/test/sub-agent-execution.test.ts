import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { executionIds } from '@ted/protocol'
import { afterEach, beforeEach, expect, expectTypeOf, test, vi } from 'vitest'
import { createAgents } from '../src/agents/index.ts'
import { addWorktree } from '../src/git.ts'
import { eventlogFile } from '../src/store/files.ts'
import { openStore, type TedStore } from '../src/store/index.ts'
import type { RunsArea } from '../src/store/runs.ts'
import { createTaskExecution } from '../src/tasks/execution.ts'
import { createSubAgents, type SubAgentDeps, type SubAgents } from '../src/tasks/sub-agents.ts'
import { makeOriginRepo, readOpenStoreFile } from './helpers.ts'

expectTypeOf<TedStore>().toExtend<RunsArea>()

let dir: string
let store: TedStore
let children: SubAgents | undefined

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ted-legacy-sub-agent-'))
  store = await openStore({ directory: path.join(dir, 'store') })
})

afterEach(async () => {
  children?.close()
  children = undefined
  vi.restoreAllMocks()
  await store.close()
  await rm(dir, { recursive: true, force: true })
})

test.each([false, true])(
  'legacy sub-agent ownership barrier, persistence failure: %s',
  async (fail) => {
    const origin = await makeOriginRepo(path.join(dir, 'source'))
    const cwd = path.join(dir, 'lead')
    await addWorktree(origin, { path: cwd, branch: 'legacy', from: 'main' })
    const task = await store.createTask({ title: 'Legacy live lead' })
    store.startTask({
      taskId: task.id,
      stage: 'work',
      branch: 'legacy',
      worktree: cwd,
      entry: { layers: [], order: [{ stage: 'work', enabled: true }] },
      repo: { name: 'widgets', repo: 'acme/widgets', copied: [], skipped: [] },
    })
    const lead = store.startRun({
      id: randomUUID(),
      agent: 'claude',
      taskId: task.id,
      cwd,
      prompt: 'Lead',
    })
    await store.persisted()
    expect(store.execution.assignment(task.id)).toBeUndefined()
    const file = await eventlogFile(path.join(dir, 'store'))
    if (!file) throw new Error('missing event log')
    const assertPersisted = () => {
      const assigned = readOpenStoreFile(
        file,
        (log) =>
          log
            .prepare(
              "SELECT COUNT(*) AS n FROM eventlog WHERE name = 'v1.TaskExecutionAssigned' AND json_extract(argsJson, '$.taskId') = ?",
            )
            .get(task.id)?.n,
      )
      expect(assigned).toBe(1)
    }
    const execution = createTaskExecution(store)
    const start = vi.fn<SubAgentDeps['runs']['start']>(async (input) => {
      assertPersisted()
      return store.startRun({ ...input, id: input.id ?? randomUUID() })
    })
    const clone = vi.fn(() => {
      assertPersisted()
      return origin
    })
    let pending: Promise<void> | undefined
    children = createSubAgents({
      store,
      runs: {
        start,
        stop: async () => {},
        send: async () => {},
        observe: () => () => {},
        output: { entries: () => [] },
      },
      agents: createAgents({}),
      find(ref) {
        const found = store.getTask(ref)
        if (!found) throw new Error('missing Task')
        return found
      },
      leadFor: async () => ({ agent: 'claude' }),
      reviewerFor: async () => ({ lead: { agent: 'claude' } }),
      visitStart: () => '',
      planReview: async (found, prompt) => ({
        prompt,
        scope: { taskId: found.id, scope: 'full', round: 1, commits: [] },
      }),
      validateSubAgents: async () => false,
      envFor: async () => ({}),
      permissionsFor: async () => 'auto',
      clonePathFor: clone,
      runFolder: async () => cwd,
      prepareExecution: async (task) => {
        await execution.local(task.id)
      },
      worktreesDir: path.join(dir, 'worktrees'),
      pump() {},
      inBackground(_what, work) {
        pending = work()
      },
    })
    const request = await children.request(
      task.id,
      { kind: 'run', runId: lead.id },
      { prompt: 'Explore', ownWorktree: true },
    )
    if (fail) vi.spyOn(store, 'persisted').mockRejectedValueOnce(new Error('event log unavailable'))
    children.begin(request.id)
    if (!pending) throw new Error('sub-agent did not enter the queue')
    if (fail) {
      await expect(pending).rejects.toThrow('event log unavailable')
      expect(clone).not.toHaveBeenCalled()
      expect(start).not.toHaveBeenCalled()
      expect(await stat(path.join(dir, 'worktrees')).catch(() => undefined)).toBeUndefined()
      expect(store.getRun(request.id)).toBeUndefined()
    } else {
      await pending
      expect(clone).toHaveBeenCalled()
      expect(start).toHaveBeenCalledOnce()
      const child = store.getRun(request.id)
      expect(child?.parentRunId).toBe(lead.id)
      expect(child?.cwd).toContain(`${path.sep}sub-agents${path.sep}`)
    }
  },
)

test('a reviewer request in Validate checks who owns the Task before Ted plans the review', async () => {
  const task = await store.createTask({ title: 'Owned elsewhere' })
  store.execution.assign({
    taskId: task.id,
    machineId: executionIds.machine('other-mac'),
    assignmentId: executionIds.assignment(randomUUID()),
    reservationId: executionIds.reservation(randomUUID()),
    operationId: executionIds.operation(randomUUID()),
    expectedGeneration: 0,
  })
  const cwd = path.join(dir, 'stale-worktree')
  store.startTask({
    taskId: task.id,
    stage: 'validate',
    branch: 'stale',
    worktree: cwd,
    entry: { layers: [], order: [{ stage: 'validate', enabled: true }] },
    repo: { name: 'widgets', repo: 'acme/widgets', copied: [], skipped: [] },
  })
  const lead = store.startRun({
    id: randomUUID(),
    agent: 'claude',
    taskId: task.id,
    cwd,
    prompt: 'Lead',
  })
  const execution = createTaskExecution(store)
  const planReview = vi.fn<SubAgentDeps['planReview']>(async (found, prompt) => ({
    prompt,
    scope: { taskId: found.id, scope: 'full', round: 1, commits: [] },
  }))
  const reviewerFor = vi.fn<SubAgentDeps['reviewerFor']>(async () => ({
    lead: { agent: 'claude' },
  }))
  children = createSubAgents({
    store,
    runs: {
      start: async () => {
        throw new Error('no Run should start')
      },
      stop: async () => {},
      send: async () => {},
      observe: () => () => {},
      output: { entries: () => [] },
    },
    agents: createAgents({}),
    find(ref) {
      const found = store.getTask(ref)
      if (!found) throw new Error('missing Task')
      return found
    },
    leadFor: async () => ({ agent: 'claude' }),
    reviewerFor,
    visitStart: () => '',
    planReview,
    validateSubAgents: async () => false,
    envFor: async () => ({}),
    permissionsFor: async () => 'auto',
    clonePathFor: () => cwd,
    runFolder: async () => cwd,
    prepareExecution: async (found) => {
      await execution.local(found.id)
    },
    worktreesDir: path.join(dir, 'worktrees'),
    pump() {},
    inBackground() {},
  })

  await expect(
    children.request(
      task.id,
      { kind: 'run', runId: lead.id },
      { prompt: 'Review', reviewer: true },
    ),
  ).rejects.toThrow('Task execution belongs to another machine')
  expect(planReview).not.toHaveBeenCalled()
  expect(reviewerFor).not.toHaveBeenCalled()
  expect(store.subAgentRequests()).toEqual([])
  expect(store.reviewScopes(task.id)).toEqual([])
})

test('a sub-agent that can’t sign in ends as failed, and the Task Lead hears it once', async () => {
  const task = await store.createTask({ title: 'Signed out' })
  const cwd = path.join(dir, 'lead')
  store.startTask({
    taskId: task.id,
    stage: 'work',
    branch: 'signed-out',
    worktree: cwd,
    entry: { layers: [], order: [{ stage: 'work', enabled: true }] },
    repo: { name: 'widgets', repo: 'acme/widgets', copied: [], skipped: [] },
  })
  const lead = store.startRun({
    id: randomUUID(),
    agent: 'claude',
    taskId: task.id,
    cwd,
    prompt: 'Lead',
  })
  const child = (name: string) =>
    store.startRun({
      id: randomUUID(),
      agent: 'codex',
      taskId: task.id,
      cwd,
      prompt: name,
      name,
      parentRunId: lead.id,
    })
  const waited = child('Waited on')
  const other = child('Not waited on')
  const turnEnded = child('Turn ended')
  const exited = child('Exited')
  const turnLines = [
    JSON.stringify({ method: 'turn/started', params: { turn: { id: 't1' } } }),
    JSON.stringify({
      method: 'turn/completed',
      params: {
        turn: {
          id: 't1',
          status: 'failed',
          error: { message: 'unauthorized', codexErrorInfo: 'unauthorized' },
        },
      },
    }),
  ].map((line, offset) => ({ offset, line }))
  let observer: Parameters<SubAgentDeps['runs']['observe']>[0] | undefined
  const sent: { runId: string; text: string }[] = []
  const background: Promise<void>[] = []
  const end = (runId: string, stopped: boolean) =>
    store.recordRunOutput(runId, {
      toOffset: 2,
      state: 'finished',
      ending: { how: stopped ? 'stopped' : 'exited', errorLines: [], at: new Date().toISOString() },
    })
  const tellFinished = (runId: string, stopped: boolean) => {
    const run = store.getRun(runId)
    if (!run) throw new Error('missing Run')
    observer?.finished?.(run, { stopped, lastLines: [] })
  }
  children = createSubAgents({
    store,
    runs: {
      start: async () => {
        throw new Error('no Run should start')
      },
      stop: async (runId) => {
        end(runId, true)
        tellFinished(runId, true)
      },
      send: async (runId, text) => {
        sent.push({ runId, text })
      },
      observe: (found) => {
        observer = found
        return () => {}
      },
      output: { entries: () => turnLines },
    },
    agents: createAgents({}),
    find(ref) {
      const found = store.getTask(ref)
      if (!found) throw new Error('missing Task')
      return found
    },
    leadFor: async () => ({ agent: 'claude' }),
    reviewerFor: async () => ({ lead: { agent: 'claude' } }),
    visitStart: () => '',
    planReview: async (found, prompt) => ({
      prompt,
      scope: { taskId: found.id, scope: 'full', round: 1, commits: [] },
    }),
    validateSubAgents: async () => false,
    envFor: async () => ({}),
    permissionsFor: async () => 'auto',
    clonePathFor: () => cwd,
    runFolder: async () => cwd,
    prepareExecution: async () => {},
    worktreesDir: path.join(dir, 'worktrees'),
    pump() {},
    inBackground(_what, work) {
      background.push(work())
    },
  })
  const caller = { kind: 'run' as const, runId: lead.id }
  const settle = async () => {
    while (background.length) await background.shift()
  }

  const waiting = children.wait(waited.id, caller, 60_000)
  const authFailed = (runId: string) => {
    const run = store.getRun(runId)
    if (!run) throw new Error('missing Run')
    observer?.authFailed?.(run)
  }
  authFailed(other.id)
  await settle()
  expect(store.getRun(other.id)?.failure).toContain('Codex needs signing in again')
  expect(sent).toEqual([
    {
      runId: lead.id,
      text: expect.stringContaining('“Not waited on”') as string,
    },
  ])

  authFailed(waited.id)
  await settle()
  expect(await waiting).toMatchObject({
    state: 'failed',
    done: true,
    error: expect.stringContaining('Codex needs signing in again') as string,
  })
  expect(sent).toHaveLength(1)

  const turnEndedWait = children.wait(turnEnded.id, caller, 60_000)
  store.recordRunOutput(turnEnded.id, { toOffset: 2, state: 'idle' })
  authFailed(turnEnded.id)
  await settle()
  expect(await turnEndedWait).toMatchObject({
    state: 'failed',
    error: expect.stringContaining('Codex needs signing in again') as string,
  })
  expect(sent).toHaveLength(1)

  end(exited.id, false)
  authFailed(exited.id)
  tellFinished(exited.id, false)
  await settle()
  expect(store.getRun(exited.id)?.failure).toContain('Codex needs signing in again')
  expect(sent.map((s) => s.text).at(-1)).toContain('“Exited”')
  expect(sent).toHaveLength(2)
})
