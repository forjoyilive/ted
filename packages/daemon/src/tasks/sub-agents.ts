import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import {
  type AgentKind,
  agentDisplayNames,
  type Effort,
  type PermissionMode,
  type Run,
  type StartSubAgentRequest,
  type SubAgent,
  type SubAgentState,
  type SubAgentWait,
  type TaskLead,
  type TaskRepo,
} from '@ted/protocol'
import { shortReference } from '@ted/protocol/reference'
import { validates } from '@ted/protocol/stage'
import { AgentDisabledError, type AgentWait, agentWait } from '../agent-eligibility.ts'
import type { Agents } from '../agents/index.ts'
import { RequestError } from '../errors.ts'
import * as git from '../git.ts'
import { promptGuidance } from '../guidance.ts'
import { resolveReference } from '../references.ts'
import type { RunManager } from '../runs/run-manager.ts'
import { type AgentTrouble, runTurn } from '../runs/run-turn.ts'
import type {
  ReviewerPurpose,
  ReviewScope,
  StoredTask,
  SubAgentRequest,
  TedStore,
} from '../store/index.ts'
import { stageTitle, subAgentPrompt, tedSubAgentPrompt } from '../workflow/workflow.ts'
import type { QueueEntry } from './queue.ts'
import type { Caller } from './tasks.ts'
import { subAgentRefusal } from './validate-settings.ts'
import { durationMs } from './worktree.ts'

interface CheckAgentInput {
  name: string
  prompt: string
  choice: ReviewerChoice
  runNow?: boolean
  timeout: string
  signal: AbortSignal
  onRun?: (runId: string) => void
}

export type CheckAgentOutcome =
  | { kind: 'held'; wait: AgentWait }
  | { kind: 'unavailable' }
  | { kind: 'timed-out' }
  | { kind: 'interrupted' }
  | { kind: 'completed'; message?: string; trouble?: AgentTrouble }
  | { kind: 'ended'; message?: string; trouble?: AgentTrouble; error?: string; stopped: boolean }

export interface SubAgents {
  request(ref: string, caller: Caller, input: StartSubAgentRequest): Promise<SubAgent>
  requestForTed(
    task: StoredTask,
    input: { name: string; prompt: string; choice: ReviewerChoice; purpose: ReviewerPurpose },
  ): string | undefined
  runForCheck(task: StoredTask, input: CheckAgentInput): Promise<CheckAgentOutcome>
  result(runId: string): Promise<SubAgentWait>
  runEnv(run: Run): Promise<Record<string, string> | undefined>
  reviewed(runId: string): boolean
  visitReviewer(task: StoredTask): string | undefined
  queued(): QueueEntry[]
  begin(id: string): void
  starting(taskId: string): number
  startingTasks(): string[]
  wait(runId: string, caller: Caller, timeoutMs: number): Promise<SubAgentWait>
  send(runId: string, caller: Caller, text: string): Promise<SubAgent>
  stop(runId: string, caller: Caller): Promise<SubAgent>
  dropFor(taskId: string): void
  ownWorktrees(task: StoredTask): string[]
  close(): void
}

export type { AgentTrouble } from '../runs/run-turn.ts'

export const maxStartsPerVisit = 2

export interface ReviewerChoice {
  lead: TaskLead
  unavailable?: AgentKind
}

export interface PlannedReview {
  prompt: string
  scope: Omit<ReviewScope, 'runId' | 'at'>
  p1OnlyFrom?: number
}

export interface SubAgentDeps {
  store: TedStore
  runs: Pick<RunManager, 'start' | 'stop' | 'send' | 'observe'> & {
    output: Pick<RunManager['output'], 'entries'>
  }
  agents: Agents
  find(ref: string): StoredTask
  leadFor(task: StoredTask): Promise<TaskLead>
  reviewerFor(task: StoredTask): Promise<ReviewerChoice>
  visitStart(task: StoredTask): string
  planReview(task: StoredTask, prompt: string): Promise<PlannedReview>
  validateSubAgents(task: StoredTask): Promise<boolean>
  envFor(task: StoredTask, repo: TaskRepo): Promise<Record<string, string>>
  permissionsFor(task: StoredTask): Promise<PermissionMode>
  clonePathFor(repo: TaskRepo): string
  runFolder(task: StoredTask): Promise<string | undefined>
  prepareExecution(task: StoredTask): Promise<void>
  worktreesDir: string
  pump(): void
  inBackground(what: string, work: () => Promise<void>): void
}

const maxNameLength = 60
const lingerMs = 1_000

export function isCheckAgent(purpose: ReviewerPurpose | undefined): boolean {
  return purpose === 'instruction-check' || purpose === 'run-now-check'
}

export function createSubAgents(deps: SubAgentDeps): SubAgents {
  const { store, runs, agents, find } = deps
  const startingNow = new Map<string, string>()
  const waits = new Map<string, number>()
  const lingering = new Map<string, NodeJS.Timeout>()
  const wakers = new Map<string, Set<() => void>>()
  const awaitingTurn = new Map<string, number>()
  const ended = new Set<string>()
  const cancelled = new Set<string>()
  const signingOut = new Set<string>()
  const exitedSignedOut = new Set<string>()
  const waitedOn = new Map<string, number>()
  let allocating: Promise<unknown> = Promise.resolve()
  let closed = false

  const forCheck = (id: string) => isCheckAgent(store.reviewerOf(id)?.purpose)

  function drop(id: string): void {
    if (startingNow.has(id)) cancelled.add(id)
    store.dropSubAgentRequest(id)
    wake(id)
  }

  function lead(ref: string, caller: Caller): { task: StoredTask; leadRun: Run } {
    if (caller.kind !== 'run') {
      throw new RequestError(403, 'only a Task Lead can start and steer sub-agents')
    }
    const task = find(ref)
    const run = store.getRun(caller.runId)
    if (run?.taskId !== task.id) {
      throw new RequestError(403, `this Run doesn’t belong to ${task.displayId}`)
    }
    if (task.leadRunId !== run.id || run.parentRunId !== undefined) {
      throw new RequestError(403, 'only the Task Lead can start and steer sub-agents')
    }
    return { task, leadRun: run }
  }

  function ownSubAgent(runId: string, caller: Caller): { run?: Run; request?: SubAgentRequest } {
    if (caller.kind !== 'run') {
      throw new RequestError(403, 'only a Task Lead can start and steer sub-agents')
    }
    if (!store.getRun(runId) && !store.subAgentRequests().some((r) => r.id === runId))
      runId = resolveReference(
        runId,
        [
          ...store
            .listRuns()
            .filter((run) => run.parentRunId === caller.runId)
            .map((run) => run.id),
          ...store
            .subAgentRequests()
            .filter((request) => request.parentRunId === caller.runId)
            .map((request) => request.id),
        ],
        'sub-agent started by this Run',
      )
    const run = store.getRun(runId)
    const request = run ? undefined : store.subAgentRequests().find((r) => r.id === runId)
    const parent = run?.parentRunId ?? request?.parentRunId
    if (!run && !request) throw new RequestError(404, `no sub-agent ${runId}`)
    if (parent !== caller.runId || forCheck(runId)) {
      throw new RequestError(403, `sub-agent ${runId} wasn’t started by this Run`)
    }
    const callerRun = store.getRun(caller.runId)
    const task = callerRun?.taskId === undefined ? undefined : store.getTask(callerRun.taskId)
    if (task?.leadRunId !== caller.runId) {
      throw new RequestError(403, 'only the Task Lead can start and steer sub-agents')
    }
    return { ...(run && { run }), ...(request && { request }) }
  }

  function stateOf(run: Run): SubAgentState {
    if (run.state === 'finished') return run.failure !== undefined ? 'failed' : 'stopped'
    return run.state
  }

  function describe(run: Run): SubAgent {
    return { id: run.id, name: run.name ?? 'Sub-agent', agent: run.agent, state: stateOf(run) }
  }

  function describeRequest(request: SubAgentRequest): SubAgent {
    return { id: request.id, name: request.name, agent: request.agent, state: 'queued' }
  }

  function turn(run: Run) {
    return runTurn(agents.get(run.agent), runs.output.entries(run.id), run.cwd)
  }

  function reported(run: Run): boolean {
    return run.failure === undefined && turn(run).reported()
  }

  function wake(runId: string): void {
    for (const waker of wakers.get(runId) ?? []) waker()
  }

  function providerFailed(run: Run, found: AgentTrouble): void {
    store.failRun(run.id, found.reason)
    deps.inBackground(`stop sub-agent “${run.name ?? 'Sub-agent'}” after a Provider error`, () =>
      runs.stop(run.id),
    )
    if (forCheck(run.id)) return
    const name = agentDisplayNames[run.agent]
    tellLead(
      run,
      `${found.reason}. Ted ended it; don’t start it again with ${name} until that’s fixed, and ask the user if you need it.`,
    )
  }

  function startsThisVisit(task: StoredTask, name: string): number {
    const since = deps.visitStart(task)
    const started = store
      .taskRunList(task.id)
      .filter((r) => r.parentRunId !== undefined && r.name === name && r.startedAt >= since)
    const queued = store
      .subAgentRequests()
      .filter((r) => r.taskId === task.id && r.name === name && r.at >= since)
    return started.length + queued.length
  }

  function subAgentWait(
    task: StoredTask,
    agent: AgentKind,
    model: string | undefined,
  ): AgentWait | undefined {
    if (agent === 'pi')
      return agentWait(store, agent, undefined, { factoryId: task.factoryId, model, agents })
    const reason = store.agentPauses()[agent]
    return reason === undefined ? undefined : { why: 'paused', reason }
  }

  function refuseRepeat(
    task: StoredTask,
    name: string,
    agent: AgentKind,
    reviewer: boolean,
    paused: string | undefined,
  ): void {
    if (paused !== undefined) {
      const providerName = agentDisplayNames[agent]
      throw new RequestError(
        409,
        `${providerName} can’t take work now (${paused}), so Ted won’t start “${name}”. ${reviewer ? 'Wait until' : 'Start it with another Provider (`--provider`), or wait until'} Settings → Providers shows ${providerName} ready.`,
      )
    }
    if (startsThisVisit(task, name) >= maxStartsPerVisit) {
      throw new RequestError(
        409,
        `“${name}” has already started ${maxStartsPerVisit} times since ${task.displayId} entered ${stageTitle(task.stage)}, so Ted won’t start it again. \`ted run wait <Run>\` shows why the earlier ones ended. Ask the user what to do with \`ted outcome ask\`.`,
      )
    }
  }

  function ownWorktree(
    task: StoredTask,
    repo: TaskRepo,
    name: string,
    from?: string,
  ): Promise<string> {
    const next = allocating.then(() => addOwnWorktree(task, repo, name, from))
    allocating = next.catch(() => undefined)
    return next
  }

  async function addOwnWorktree(
    task: StoredTask,
    repo: TaskRepo,
    name: string,
    from?: string,
  ): Promise<string> {
    const clone = deps.clonePathFor(repo)
    const base = `${task.branch ?? `ted/${task.displayId.toLowerCase()}`}-${slug(name)}`
    let branch = base
    for (let n = 2; await git.branchExists(clone, branch); n++) branch = `${base}-${n}`
    const dir = path.join(
      deps.worktreesDir,
      task.displayId,
      'sub-agents',
      branch.split('/').at(-1) ?? 'sub-agent',
    )
    await mkdir(path.dirname(dir), { recursive: true })
    const head = from ?? (await git.revParse(repo.worktree, 'HEAD'))
    await git.addWorktree(clone, { path: dir, branch, from: head })
    return dir
  }

  async function launch(request: SubAgentRequest): Promise<void> {
    const task = find(request.taskId)
    const parent = store.getRun(request.parentRunId)
    const repo = task.repos.find((r) => !r.removed)
    const detached = forCheck(request.id)
    const parentEnded = (run: Run | undefined) => !detached && (!run || run.state === 'finished')
    if (!parent || parentEnded(parent) || !repo || task.archived) {
      drop(request.id)
      return
    }
    await deps.prepareExecution(task)
    const current = find(task.id)
    if (
      cancelled.has(request.id) ||
      (!detached && current.stopped) ||
      current.archived ||
      parentEnded(store.getRun(parent.id))
    ) {
      drop(request.id)
      return
    }
    const shared = (await deps.runFolder(task)) ?? repo.worktree
    const reviewed = store
      .reviewScopes(task.id)
      .find((s) => s.runId === request.id)
      ?.commits.find((c) => c.name === repo.name)?.commit
    const cwd = request.ownWorktree ? await ownWorktree(task, repo, request.name, reviewed) : shared
    const fromTed =
      store.reviewerOf(request.id)?.purpose === 'loop-check' ||
      detached ||
      store.p1OnlyReview(request.id) ||
      store.reviewScopes(task.id).some((s) => s.runId === request.id && s.scope !== 'full')
    const prompt = fromTed
      ? await tedSubAgentPrompt(request.prompt, promptGuidance(store.settings()))
      : await subAgentPrompt(task.displayId, request.prompt, promptGuidance(store.settings()))
    const env = { ...(await deps.envFor(task, repo)), TED_TASK: task.displayId }
    const permissions = await deps.permissionsFor(task)
    if (cancelled.has(request.id)) {
      if (cwd !== shared) {
        await git.removeWorktree(deps.clonePathFor(repo), cwd).catch(() => undefined)
      }
      return
    }
    try {
      await runs.start({
        id: request.id,
        agent: request.agent,
        prompt,
        cwd,
        taskId: task.id,
        parentRunId: request.parentRunId,
        name: request.name,
        env,
        permissions,
        ...(request.model !== undefined && { model: request.model }),
        ...(request.effort !== undefined && { effort: request.effort }),
      })
    } catch (error) {
      if (error instanceof AgentDisabledError && cwd !== shared)
        await git.removeWorktree(deps.clonePathFor(repo), cwd)
      throw error
    }
    if (cancelled.has(request.id)) await runs.stop(request.id)
  }

  function holdsReview(runId: string): boolean {
    if (store.subAgentRequests().some((r) => r.id === runId)) return true
    const run = store.getRun(runId)
    if (!run || run.failure !== undefined) return false
    if (run.state === 'finished') return reported(run)
    if (run.state === 'working' || run.state === 'waiting' || awaitingTurn.has(run.id)) return true
    return reported(run)
  }

  function validateReviewer(task: StoredTask): string | undefined {
    const since = deps.visitStart(task)
    return store
      .reviewers(task.id)
      .find(
        (r) =>
          r.purpose === 'review' && validates(r.stage) && r.at >= since && holdsReview(r.runId),
      )?.runId
  }

  function isVisitReviewer(task: StoredTask, runId: string): boolean {
    const since = deps.visitStart(task)
    return store
      .reviewers(task.id)
      .some(
        (r) => r.runId === runId && r.purpose === 'review' && validates(r.stage) && r.at >= since,
      )
  }

  function setWaiting(leadRunId: string, delta: 1 | -1): void {
    const count = (waits.get(leadRunId) ?? 0) + delta
    if (count > 0) {
      waits.set(leadRunId, count)
      clearTimeout(lingering.get(leadRunId))
      lingering.delete(leadRunId)
      store.setOnSubAgents(leadRunId, true)
      return
    }
    waits.delete(leadRunId)
    if (closed) return
    lingering.set(
      leadRunId,
      setTimeout(() => {
        lingering.delete(leadRunId)
        if (!waits.has(leadRunId)) store.setOnSubAgents(leadRunId, false)
        deps.pump()
      }, lingerMs),
    )
  }

  async function waitFor(
    runId: string,
    timeoutMs: number,
    waiting?: { start(): void; end(): void },
  ): Promise<SubAgentWait> {
    const endedBefore = store.getRun(runId)?.state === 'finished'
    const check = (): SubAgentWait | undefined => {
      const run = store.getRun(runId)
      if (!run) {
        const request = store.subAgentRequests().find((r) => r.id === runId)
        if (request) return undefined
        return {
          id: runId,
          name: 'Sub-agent',
          agent: 'claude',
          state: 'stopped',
          done: true,
          error: 'The sub-agent never started: its request was dropped.',
        }
      }
      if (run.state === 'working' || run.state === 'waiting') return undefined
      if (run.state !== 'finished' && signingOut.has(run.id)) return undefined
      if (run.state === 'finished' && !endedBefore && !ended.has(run.id)) return undefined
      const latest = turn(run)
      if (run.state === 'idle') {
        if (!latest.endedSince(awaitingTurn.get(run.id) ?? 0)) return undefined
        awaitingTurn.delete(run.id)
      }
      const message = latest.finalMessage()
      const found = run.failure === undefined ? latest.trouble() : undefined
      const error = run.failure ?? found?.reason
      return {
        ...describe(run),
        ...(error !== undefined && { state: 'failed' as const }),
        done: true,
        ...(message !== undefined && { message }),
        ...(error !== undefined && { error }),
      }
    }
    const now = check()
    if (now) return now
    waiting?.start()
    try {
      return await new Promise<SubAgentWait>((resolve) => {
        const set = wakers.get(runId) ?? new Set()
        wakers.set(runId, set)
        const finish = (result: SubAgentWait) => {
          clearTimeout(timer)
          set.delete(waker)
          if (set.size === 0) wakers.delete(runId)
          resolve(result)
        }
        const pending = (): SubAgentWait => {
          const run = store.getRun(runId)
          const request = store.subAgentRequests().find((r) => r.id === runId)
          const current = run ? describe(run) : request ? describeRequest(request) : undefined
          return {
            ...(current ?? { id: runId, name: 'Sub-agent', agent: 'claude', state: 'queued' }),
            done: false,
          }
        }
        const waker = () => {
          const result = closed ? pending() : check()
          if (result) finish(result)
        }
        const timer = setTimeout(() => finish(pending()), timeoutMs)
        set.add(waker)
      })
    } finally {
      waiting?.end()
    }
  }

  const unsubscribe = store.subscribe((event) => {
    // RunManager reports a batch's sign-in error after the state it saved, in the same tick.
    if (event.type === 'run-output') queueMicrotask(() => wake(event.runId))
    if (event.type === 'run-updated' && event.run.state !== 'finished')
      queueMicrotask(() => wake(event.run.id))
    if (event.type === 'run-updated' && event.run.state === 'finished') {
      const parentId = event.run.id
      setImmediate(() => {
        if (closed) return
        for (const request of store.subAgentRequests()) {
          if (request.parentRunId === parentId && !forCheck(request.id)) drop(request.id)
        }
        for (const child of store.listRuns()) {
          if (child.parentRunId === parentId && child.state !== 'finished' && !forCheck(child.id)) {
            deps.inBackground('stop a sub-agent whose Task Lead stopped', () => runs.stop(child.id))
          }
        }
      })
    }
  })

  runs.observe({
    turnEnded(run) {
      if (closed || run.parentRunId === undefined || run.failure !== undefined) return
      const found = turn(run).trouble()
      if (!found || (found.cause === 'sign-in' && !forCheck(run.id))) return
      providerFailed(run, found)
    },
    finished(run, ending) {
      try {
        ended.add(run.id)
        subAgentFinished(run, ending)
      } finally {
        wake(run.id)
      }
    },
    authFailed(run) {
      if (run.parentRunId === undefined || closed || forCheck(run.id)) return
      if (run.state === 'finished') {
        exitedSignedOut.add(run.id)
        return
      }
      if (signingOut.has(run.id)) return
      signingOut.add(run.id)
      store.failRun(run.id, signInFailure(run))
      deps.inBackground('end a sub-agent that can’t sign in', () => runs.stop(run.id))
    },
  })

  function signInFailure(run: Run): string {
    const name = agentDisplayNames[run.agent]
    return `${name} needs signing in again. Sign in to ${name} under Settings → Providers, then start the sub-agent again.`
  }

  function tellLead(run: Run, what: string): void {
    if (run.parentRunId === undefined || waitedOn.has(run.id)) return
    const parent = store.getRun(run.parentRunId)
    if (!parent || parent.state === 'finished') return
    deps.inBackground('tell the Task Lead a sub-agent failed', () =>
      runs.send(
        parent.id,
        `Your sub-agent “${run.name ?? 'Sub-agent'}” (Run ${shortReference(run.id)}) failed: ${what}`,
      ),
    )
  }

  function subAgentFinished(
    run: Run,
    { stopped, lastLines }: { stopped: boolean; lastLines: string[] },
  ) {
    if (run.parentRunId === undefined || closed) return
    const exitedOut = exitedSignedOut.delete(run.id)
    if (signingOut.delete(run.id)) {
      const name = agentDisplayNames[run.agent]
      tellLead(
        run,
        `${name} needs signing in again. Ted ended it; start it again once ${name} is signed in.`,
      )
      return
    }
    if (stopped) return
    if (exitedOut) {
      store.failRun(run.id, signInFailure(run))
      const name = agentDisplayNames[run.agent]
      tellLead(run, `${name} needs signing in again. Start it again once ${name} is signed in.`)
      return
    }
    if (run.failure !== undefined) return
    const error =
      turn(run).trouble()?.reason ??
      ['The sub-agent’s process ended before it finished its turn.', ...lastLines.slice(-10)].join(
        '\n',
      )
    if (forCheck(run.id)) {
      store.failRun(run.id, error)
      return
    }
    store.failRun(run.id, error)
    tellLead(
      run,
      `its process ended before it finished. Decide what to do next; \`ted run wait ${shortReference(run.id)}\` shows its last message.`,
    )
  }

  for (const request of store.subAgentRequests()) {
    const parent = store.getRun(request.parentRunId)
    if (!parent || parent.state === 'finished' || forCheck(request.id))
      store.dropSubAgentRequest(request.id)
  }

  async function result(runId: string): Promise<SubAgentWait> {
    for (;;) {
      const waited = await waitFor(runId, 60_000)
      if (waited.done || closed) return waited
    }
  }

  async function cancelForCheck(runId: string): Promise<void> {
    if (!forCheck(runId)) return
    if (store.subAgentRequests().some((r) => r.id === runId)) {
      drop(runId)
      return
    }
    const run = store.getRun(runId)
    if (run && run.state !== 'finished') await runs.stop(runId)
  }

  function started(runId: string, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const settle = (value: boolean) => {
        unsubscribeStart()
        signal.removeEventListener('abort', aborted)
        resolve(value)
      }
      const aborted = () => settle(false)
      const unsubscribeStart = store.subscribe((event) => {
        if (event.type === 'run-updated' && event.run.id === runId) settle(true)
      })
      signal.addEventListener('abort', aborted, { once: true })
      if (signal.aborted) settle(false)
      else if (store.getRun(runId) !== undefined) settle(true)
    })
  }

  type CheckWait = SubAgentWait | 'timed-out' | 'interrupted'

  async function awaitReport(
    runId: string,
    timeout: string,
    signal: AbortSignal,
  ): Promise<CheckWait> {
    const queued = new AbortController()
    const resulting = result(runId)
    void resulting.then(
      () => queued.abort(),
      () => queued.abort(),
    )
    const running = await started(runId, AbortSignal.any([signal, queued.signal]))
    if (signal.aborted) return 'interrupted'
    if (!running) return resulting
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<'timed-out'>((resolve) => {
      timer = setTimeout(() => resolve('timed-out'), durationMs(timeout))
    })
    const stopped = Promise.withResolvers<'interrupted'>()
    const abort = () => stopped.resolve('interrupted')
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await Promise.race([resulting, late, stopped.promise])
    } finally {
      signal.removeEventListener('abort', abort)
      clearTimeout(timer)
    }
  }

  return {
    async request(ref, caller, input) {
      const { task, leadRun } = lead(ref, caller)
      if (task.stage === 'backlog' || task.stage === 'done' || task.archived) {
        throw new RequestError(409, `${task.displayId} isn’t running`)
      }
      if (input.reviewer === true) {
        if (input.agent !== undefined || input.model !== undefined || input.effort !== undefined) {
          throw new RequestError(
            400,
            'the reviewer’s Provider, model and effort come from the `reviewer` setting; leave them out',
          )
        }
        if (validates(task.stage)) await deps.prepareExecution(task)
        const planned = validates(task.stage)
          ? await deps.planReview(task, input.prompt)
          : undefined
        const choice = await deps.reviewerFor(task)
        const earlier = validates(task.stage) ? validateReviewer(task) : undefined
        if (earlier !== undefined) {
          throw new RequestError(
            409,
            `this Validate visit already has its reviewer (Run ${shortReference(earlier)}), and each visit gets one review. Wait for its findings with \`ted run wait ${shortReference(earlier)}\`, or send it a follow-up with \`ted run send ${shortReference(earlier)} "<text>"\`.`,
          )
        }
        const reviewerName = `Reviewer · ${stageTitle(task.stage)}`
        refuseRepeat(
          task,
          reviewerName,
          choice.lead.agent,
          true,
          store.agentPauses()[choice.lead.agent],
        )
        const id = crypto.randomUUID()
        const request = store.requestSubAgent({
          id,
          taskId: task.id,
          parentRunId: leadRun.id,
          name: reviewerName,
          agent: choice.lead.agent,
          ...(choice.lead.model !== undefined && { model: choice.lead.model }),
          ...(choice.lead.effort !== undefined && { effort: choice.lead.effort }),
          prompt: planned?.prompt ?? input.prompt,
          ownWorktree: input.ownWorktree === true,
        })
        store.chooseReviewer({
          runId: id,
          taskId: task.id,
          stage: task.stage,
          purpose: 'review',
          agent: choice.lead.agent,
          ...(choice.unavailable !== undefined && { unavailable: choice.unavailable }),
        })
        if (planned) store.recordReviewScope({ ...planned.scope, runId: id })
        if (planned?.p1OnlyFrom !== undefined) {
          store.recordP1OnlyReview({
            runId: id,
            taskId: task.id,
            round: planned.scope.round,
            from: planned.p1OnlyFrom,
          })
        }
        deps.pump()
        const started = store.getRun(request.id)
        return started ? describe(started) : describeRequest(request)
      }
      if (validates(task.stage) && !(await deps.validateSubAgents(task))) {
        throw new RequestError(409, subAgentRefusal)
      }
      const fallback = await deps.leadFor(task)
      const agent: AgentKind = input.agent ?? fallback.agent
      const sameAgent = agent === fallback.agent
      const model = input.model ?? (sameAgent ? fallback.model : undefined)
      const effort: Effort | undefined = input.effort ?? (sameAgent ? fallback.effort : undefined)
      const name = (input.name?.trim() || firstHeading(input.prompt) || 'Sub-agent').slice(
        0,
        maxNameLength,
      )
      const wait = subAgentWait(task, agent, model)
      refuseRepeat(task, name, agent, false, wait?.why === 'paused' ? wait.reason : undefined)
      if (wait?.why === 'settings') throw new RequestError(409, wait.reason)
      const request = store.requestSubAgent({
        id: crypto.randomUUID(),
        taskId: task.id,
        parentRunId: leadRun.id,
        name,
        agent,
        ...(model !== undefined && { model }),
        ...(effort !== undefined && { effort }),
        prompt: input.prompt,
        ownWorktree: input.ownWorktree === true,
      })
      deps.pump()
      const started = store.getRun(request.id)
      return started ? describe(started) : describeRequest(request)
    },
    queued() {
      return store.subAgentRequests().flatMap((request, i) => {
        if (startingNow.has(request.id)) return []
        const task = store.getTask(request.taskId)
        return task
          ? [{ id: request.id, kind: 'sub-agent' as const, rank: i, factoryId: task.factoryId }]
          : []
      })
    },
    begin(id) {
      const request = store.subAgentRequests().find((r) => r.id === id)
      if (!request || startingNow.has(id)) return
      startingNow.set(id, request.taskId)
      deps.inBackground(`start sub-agent “${request.name}”`, async () => {
        try {
          await launch(request)
        } catch (error) {
          if (error instanceof AgentDisabledError) return
          store.dropSubAgentRequest(id)
          throw error
        } finally {
          startingNow.delete(id)
          cancelled.delete(id)
          wake(id)
          deps.pump()
        }
      })
    },
    starting(taskId) {
      return [...startingNow.values()].filter((id) => id === taskId).length
    },
    startingTasks: () => [...startingNow.values()],
    async wait(runId, caller, timeoutMs) {
      const { run, request } = ownSubAgent(runId, caller)
      runId = run?.id ?? request?.id ?? runId
      const leadRunId = caller.kind === 'run' ? caller.runId : ''
      const child = runId
      return waitFor(runId, timeoutMs, {
        start: () => {
          waitedOn.set(child, (waitedOn.get(child) ?? 0) + 1)
          setWaiting(leadRunId, 1)
          deps.pump()
        },
        end: () => {
          const left = (waitedOn.get(child) ?? 0) - 1
          if (left > 0) waitedOn.set(child, left)
          else waitedOn.delete(child)
          setWaiting(leadRunId, -1)
        },
      })
    },
    async runEnv(run) {
      if (run.parentRunId === undefined || run.taskId === undefined) return undefined
      const task = store.getTask(run.taskId)
      const repo = task?.repos.find((r) => !r.removed)
      if (!task || !repo) return undefined
      return { ...(await deps.envFor(task, repo)), TED_TASK: task.displayId }
    },
    result,
    reviewed(runId) {
      const run = store.getRun(runId)
      return run !== undefined && reported(run)
    },
    visitReviewer: (task) => (validates(task.stage) ? validateReviewer(task) : undefined),
    requestForTed(task, { name, prompt, choice, purpose }) {
      const leadRunId = task.leadRunId
      const leadRun = leadRunId === undefined ? undefined : store.getRun(leadRunId)
      if (!leadRun || leadRun.state === 'finished' || task.archived) return undefined
      const id = crypto.randomUUID()
      store.requestSubAgent({
        id,
        taskId: task.id,
        parentRunId: leadRun.id,
        name,
        agent: choice.lead.agent,
        ...(choice.lead.model !== undefined && { model: choice.lead.model }),
        ...(choice.lead.effort !== undefined && { effort: choice.lead.effort }),
        prompt,
        ownWorktree: false,
      })
      store.chooseReviewer({
        runId: id,
        taskId: task.id,
        stage: task.stage,
        purpose,
        agent: choice.lead.agent,
        ...(choice.unavailable !== undefined && { unavailable: choice.unavailable }),
      })
      deps.pump()
      return id
    },
    async runForCheck(task, { name, prompt, choice, runNow, onRun, timeout, signal }) {
      const wait = subAgentWait(task, choice.lead.agent, choice.lead.model)
      if (wait) return { kind: 'held', wait }
      const parentId = task.leadRunId
      if (parentId === undefined || store.getRun(parentId) === undefined || task.archived)
        return { kind: 'unavailable' }
      const id = crypto.randomUUID()
      store.chooseReviewer({
        runId: id,
        taskId: task.id,
        stage: task.stage,
        purpose: runNow === true ? 'run-now-check' : 'instruction-check',
        agent: choice.lead.agent,
        ...(choice.unavailable !== undefined && { unavailable: choice.unavailable }),
      })
      store.requestSubAgent({
        id,
        taskId: task.id,
        parentRunId: parentId,
        name,
        agent: choice.lead.agent,
        ...(choice.lead.model !== undefined && { model: choice.lead.model }),
        ...(choice.lead.effort !== undefined && { effort: choice.lead.effort }),
        prompt,
        ownWorktree: false,
      })
      deps.pump()
      let outcome: CheckWait
      try {
        onRun?.(id)
        outcome = await awaitReport(id, timeout, signal)
      } finally {
        await cancelForCheck(id).catch(() => undefined)
      }
      if (outcome === 'interrupted' || outcome === 'timed-out') return { kind: outcome }
      const run = store.getRun(id)
      const trouble = run && turn(run).trouble()
      const report = {
        ...(outcome.message !== undefined && { message: outcome.message }),
        ...(trouble && { trouble }),
      }
      if (
        outcome.error !== undefined ||
        outcome.state === 'stopped' ||
        outcome.state === 'failed'
      ) {
        return {
          kind: 'ended',
          ...report,
          stopped: outcome.state === 'stopped',
          ...(outcome.error !== undefined && { error: outcome.error }),
        }
      }
      return { kind: 'completed', ...report }
    },
    async send(runId, caller, text) {
      const { run, request } = ownSubAgent(runId, caller)
      if (!run) {
        throw new RequestError(
          409,
          `sub-agent “${request?.name}” hasn’t started yet; wait for it first`,
        )
      }
      if (run.state === 'finished') {
        throw new RequestError(409, `sub-agent “${run.name ?? 'Sub-agent'}” has stopped`)
      }
      const task = run.taskId === undefined ? undefined : store.getTask(run.taskId)
      const current = task && validates(task.stage) ? validateReviewer(task) : undefined
      if (task && current !== undefined && current !== run.id && isVisitReviewer(task, run.id)) {
        throw new RequestError(
          409,
          `this reviewer gave no review, and this Validate visit’s review now belongs to Run ${shortReference(current)}. Send follow-ups to that one with \`ted run send ${shortReference(current)} "<text>"\`.`,
        )
      }
      awaitingTurn.set(run.id, store.runReadOffset(run.id))
      await runs.send(run.id, text).catch((error: unknown) => {
        awaitingTurn.delete(run.id)
        throw error
      })
      return describe(store.getRun(run.id) ?? run)
    },
    async stop(runId, caller) {
      const { run, request } = ownSubAgent(runId, caller)
      if (request) {
        drop(request.id)
        return { ...describeRequest(request), state: 'stopped' }
      }
      if (!run) throw new RequestError(404, `no sub-agent ${runId}`)
      await runs.stop(run.id)
      return describe(store.getRun(run.id) ?? run)
    },
    dropFor(taskId) {
      for (const request of store.subAgentRequests(taskId)) drop(request.id)
    },
    ownWorktrees(task) {
      const own = path.join(deps.worktreesDir, task.displayId, 'sub-agents') + path.sep
      return store
        .taskRunList(task.id)
        .filter((r) => r.parentRunId !== undefined && r.cwd.startsWith(own))
        .map((r) => r.cwd)
    },
    close() {
      closed = true
      unsubscribe()
      for (const timer of lingering.values()) clearTimeout(timer)
      lingering.clear()
      for (const set of wakers.values()) for (const waker of set) waker()
    },
  }
}

export function firstHeading(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line.trim())
    if (match?.[1]) return match[1]
  }
  return undefined
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 30)
      .replace(/-+$/, '') || 'sub-agent'
  )
}
