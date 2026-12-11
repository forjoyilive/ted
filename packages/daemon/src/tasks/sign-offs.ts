import { createHash } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentStageId,
  Comment,
  CommentGate,
  SandboxAccessChange,
  Task,
  TaskGates,
  TaskRepo,
} from '@ted/protocol'
import { bindsApproval, mergesHere, setupGateStage, signsOffCode } from '@ted/protocol/stage'
import * as git from '../git.ts'
import { redactSecrets } from '../redact.ts'
import type { StoredTask, TedStore } from '../store/index.ts'
import { workflowAccessChanges } from '../workflow/access.ts'
import {
  type OvernightGuard,
  overnightGuardTexts,
  type ResolvedWorkflow,
} from '../workflow/resolve.ts'
import type { WorkflowResolution } from '../workflow/workflows.ts'
import { taskAutopilot, unvettedReason } from './autopilot.ts'
import { touchesSettings } from './checks.ts'
import { entersMerge } from './cleanup.ts'
import type { PullRequestTarget } from './pull-requests.ts'
import { readChanges, type WorktreeReads } from './worktree-reads.ts'

export interface SignOffPort {
  store: TedStore
  find(id: string): StoredTask
  taskWorkflow(
    task: StoredTask,
    options?: { fetch?: boolean; inheritedGates?: boolean; keepGates?: OvernightGuard },
  ): Promise<WorkflowResolution>
  primaryRepo(
    task: StoredTask,
    workflow: ResolvedWorkflow,
  ): { repo: TaskRepo | undefined; baseBranch: string | undefined; repos: number }
  pullRequestTargets(task: StoredTask): Promise<PullRequestTarget[]>
  visitStart(task: Task): string
  openGateRequest(task: Task): Comment | undefined
}

export type SignOffs = ReturnType<typeof createSignOffs>

export function accessDetails(
  access: SandboxAccessChange[] | undefined,
): Pick<CommentGate, 'sandboxAccess' | 'sandboxAccessUnknown'> {
  if (access === undefined) return { sandboxAccessUnknown: true as const }
  return access.length > 0 ? { sandboxAccess: access } : {}
}

export function visitStart(store: Pick<TedStore, 'listStageEntries'>, task: Task): string {
  return store.listStageEntries(task.id).findLast((e) => e.stage === task.stage)?.at ?? ''
}

export function lastApproval(
  store: Pick<TedStore, 'listComments'>,
  task: Pick<Task, 'id'>,
): Comment | undefined {
  return store
    .listComments(task.id)
    .findLast(
      (c) =>
        c.kind === 'signoff' &&
        c.gate !== undefined &&
        !mergesHere(c.stage ?? '') &&
        c.answer?.kind === 'approved',
    )
}

export function recordSkipped(store: TedStore, taskId: string, stage: AgentStageId): void {
  store.gateSkippedOvernight(taskId, stage)
}

export function recordKept(
  store: TedStore,
  taskId: string,
  stage: AgentStageId,
  reason: OvernightGuard,
  since: string,
): void {
  if (!store.overnightGateHistory(taskId, stage, since).kept)
    store.gateKeptOvernight(taskId, stage, reason)
}

export function skippedSince(
  store: TedStore,
  taskId: string,
  stage: AgentStageId,
  since: string,
): boolean {
  return store.overnightGateHistory(taskId, stage, since).skipped
}

async function settingsFingerprint(worktree: string): Promise<string> {
  const seen: string[] = []
  const walk = async (file: string): Promise<void> => {
    const info = await lstat(file).catch(() => undefined)
    if (!info) return
    seen.push(`${file}:${info.size}:${info.mtimeMs}:${info.ino}`)
    if (!info.isDirectory()) return
    for (const name of (await readdir(file)).sort()) await walk(path.join(file, name))
  }
  await walk(path.join(worktree, '.ted'))
  return createHash('sha256').update(seen.join('\n')).digest('hex')
}

export function createSignOffs(port: SignOffPort) {
  const { store, find, taskWorkflow, primaryRepo, pullRequestTargets, visitStart } = port
  const mergeGuards = new Map<string, { key: string; guard: OvernightGuard | undefined }>()

  async function access(
    task: StoredTask,
    workflow: ResolvedWorkflow,
  ): Promise<SandboxAccessChange[] | undefined> {
    const { repo, baseBranch } = primaryRepo(task, workflow)
    if (!repo) return undefined
    const file = '.ted/workflow.yaml'
    try {
      const base = `origin/${baseBranch ?? (await git.defaultBranch(repo.worktree))}`
      const from = await git.mergeBase(repo.worktree, base, 'HEAD')
      const read = async (commit: string) =>
        (await git.blobIds(repo.worktree, commit, [file]))[file] === undefined
          ? undefined
          : await git.showFile(repo.worktree, commit, file)
      return workflowAccessChanges(await read(from), await read('HEAD'))
    } catch (error) {
      console.error(
        `couldn’t compare sandbox access for ${task.displayId}:`,
        redactSecrets(error instanceof Error ? error.message : String(error)),
      )
      return undefined
    }
  }

  async function settingsGuard(
    task: StoredTask,
    workflow: ResolvedWorkflow,
    reads?: WorktreeReads,
  ): Promise<OvernightGuard | undefined> {
    if (!task.repos.some((r) => !r.removed)) {
      return task.stage === 'backlog' ? undefined : 'unreadable'
    }
    const { repo, baseBranch, repos } = primaryRepo(task, workflow)
    if (!repo) return repos > 1 ? undefined : 'unreadable'
    try {
      const atMerge = mergesHere(task.stage)
      const signed = atMerge ? repo.pullRequest?.signedOff : undefined
      const head = atMerge ? await git.headCommit(repo.worktree) : ''
      const edits = atMerge ? await settingsFingerprint(repo.worktree) : ''
      const key = `${visitStart(task)}:${head}:${signed ?? ''}:${edits}`
      const cached = atMerge ? mergeGuards.get(task.id) : undefined
      if (cached?.key === key) return cached.guard
      const base = `origin/${baseBranch ?? (await git.defaultBranch(repo.worktree))}`
      let touched = touchesSettings(
        (await readChanges(reads, repo.worktree, base)).files.map((f) => f.path),
      )
      if (!touched && signed !== undefined && signed !== head) {
        const from = await git.mergeBase(repo.worktree, base, signed)
        const merging = await git.changesBetween(repo.worktree, { from, to: signed })
        touched = touchesSettings(merging.map((f) => f.path))
      }
      const guard = touched ? ('settings' as const) : undefined
      if (atMerge) mergeGuards.set(task.id, { key, guard })
      return guard
    } catch {
      return 'unreadable'
    }
  }

  async function guard(
    task: StoredTask,
    workflow: ResolvedWorkflow,
    reads?: WorktreeReads,
  ): Promise<OvernightGuard | undefined> {
    const unvetted = unvettedReason(
      { fromAutomation: store.createdByAutomation(task.id), source: task.source },
      store.settings(),
    )
    return unvetted ?? (await settingsGuard(task, workflow, reads))
  }

  async function workflowFor(
    task: StoredTask,
    options?: { fetch?: boolean; reads?: WorktreeReads },
  ): Promise<WorkflowResolution> {
    const plain = await taskWorkflow(task, options)
    if (!taskAutopilot(task)) return plain
    const kept = await guard(task, plain.workflow, options?.reads)
    if (kept === undefined) return plain
    const resolution = await taskWorkflow(task, { fetch: false, keepGates: kept })
    const { workflow } = resolution
    if (!mergesHere(task.stage) || !workflow.overnightKept) return resolution
    const unseen = !(await stillCovers(task))
    return {
      ...resolution,
      workflow: { ...workflow, overnightKept: { ...workflow.overnightKept, unseen } },
    }
  }

  async function stillCovers(task: StoredTask): Promise<boolean> {
    const signedRepos = task.repos.filter((r) => !r.removed && r.pullRequest?.signedOff)
    if (signedRepos.length === 0) return false
    const since = store.listStageEntries(task.id).findLast((e) => !bindsApproval(e.stage))?.at ?? ''
    const covers = async (repo: TaskRepo): Promise<boolean> => {
      const signed = repo.pullRequest?.signedOff
      if (signed === undefined) return false
      const bound = new Set(store.approvalsBoundToCommit(task.id, signed))
      const approved = store
        .listComments(task.id)
        .filter(
          (c) => c.gate && c.answer?.kind === 'approved' && c.answer.at >= since && bound.has(c.id),
        )
      if (approved.some((c) => mergesHere(c.stage ?? ''))) return true
      if (!approved.some((c) => signsOffCode(c.stage ?? ''))) return false
      return git.headCommit(repo.worktree).then(
        (head) => head === signed,
        () => false,
      )
    }
    for (const repo of signedRepos) if (!(await covers(repo))) return false
    return true
  }

  async function commitsToCover(
    task: StoredTask,
    workflow: ResolvedWorkflow,
  ): Promise<{ name: string; commit: string }[]> {
    const { repo: primary } = primaryRepo(task, workflow)
    const live = task.repos.filter((r) => !r.removed)
    const ordered = primary ? [primary, ...live.filter((r) => r.name !== primary.name)] : live
    const heads = await Promise.all(
      ordered.map((repo) =>
        git.headCommit(repo.worktree).then(
          (commit) => [{ name: repo.name, commit }],
          () => [],
        ),
      ),
    )
    return heads.flat()
  }

  function requested(
    taskId: string,
    requestId: string,
    commits: readonly { name: string; commit: string }[],
  ): void {
    for (const { name, commit } of commits) store.gateRequestedFor(taskId, requestId, name, commit)
  }

  async function approvedCommit(
    task: StoredTask,
    comment: Comment,
    repo: TaskRepo,
    base: string,
  ): Promise<string | undefined> {
    const requestedCommit = store.gateRequestCommit(task.id, comment.id, repo.name)
    if (requestedCommit === undefined) return undefined
    const changes = await git.workingChanges(repo.worktree, `origin/${base}`, {
      untracked: false,
    })
    const same = changes.head === requestedCommit && !changes.files.some((f) => f.uncommitted)
    return same ? changes.head : undefined
  }

  async function approved(
    task: StoredTask,
    comment: Comment,
    workflow: ResolvedWorkflow,
  ): Promise<void> {
    const stage = comment.stage ?? ''
    const toMerge = entersMerge(stage, workflow.next(stage), workflow.stages)
    if (!bindsApproval(stage) && !toMerge) return
    if (!signsOffCode(stage) && !toMerge) {
      for (const repo of task.repos) {
        const commit = repo.pullRequest?.signedOff
        if (!repo.removed && commit !== undefined)
          store.gateApprovalBound(task.id, comment.id, repo.name, commit)
      }
      return
    }
    const targets = await pullRequestTargets(task)
    for (const target of targets) {
      const repo = task.repos.find((r) => r.name === target.name)
      if (!repo) continue
      const commit = await approvedCommit(task, comment, repo, target.base).catch(() => undefined)
      if (commit !== undefined) store.gateApprovalBound(task.id, comment.id, repo.name, commit)
    }
  }

  function requestedThisVisit(task: Task): boolean {
    const since = visitStart(task)
    return store
      .listComments(task.id)
      .some((c) => c.gate && c.stage === task.stage && c.createdAt >= since)
  }

  function on(task: Task, workflow: ResolvedWorkflow, stage: AgentStageId): boolean {
    if (workflow.settings.stages[stage]?.gate === true) return true
    if (stage === task.stage && port.openGateRequest(task)) return true
    return (
      workflow.overnightGates?.includes(stage) === true &&
      stage === task.stage &&
      requestedThisVisit(task)
    )
  }

  function keptThisVisit(task: Task): boolean {
    return store.overnightGateHistory(task.id, task.stage, visitStart(task)).kept
  }

  function skippedThisVisit(task: Task): boolean {
    return skippedSince(store, task.id, task.stage, visitStart(task))
  }

  function markSkipped(task: Task, workflow: ResolvedWorkflow, stage: AgentStageId): void {
    if (workflow.overnightGates?.includes(stage) && !skippedThisVisit(task))
      recordSkipped(store, task.id, stage)
  }

  function markKept(task: Task, workflow: ResolvedWorkflow, stage: AgentStageId): void {
    const kept = workflow.overnightKept
    if (kept?.stages.includes(stage) && !keptThisVisit(task))
      store.gateKeptOvernight(task.id, stage, kept.reason)
  }

  async function rows(taskId: string): Promise<TaskGates> {
    const plain = await taskWorkflow(find(taskId), { fetch: false, inheritedGates: true })
    const task = find(taskId)
    const finished = task.archived || task.stage === 'done'
    const overnightMode = taskAutopilot(task)
    const kept = overnightMode && !finished ? await guard(task, plain.workflow) : undefined
    const { workflow } =
      kept === undefined
        ? plain
        : await taskWorkflow(task, { fetch: false, inheritedGates: true, keepGates: kept })
    const overrides = task.gateOverrides ?? {}
    // SAFETY: indexOf only compares; Backlog or Done gives -1.
    const position = workflow.order.indexOf(task.stage as AgentStageId)
    const list = workflow.order
      .filter((stage) => workflow.stages.includes(stage))
      .map((stage) => {
        const required = task.forcedGates.includes(stage)
          ? 'Required by Ted for this Task'
          : task.setup && setupGateStage(stage)
            ? 'Required for Factory setup'
            : signsOffCode(stage) && kept !== undefined
              ? `Required while Autopilot is on: ${overnightGuardTexts[kept]}`
              : undefined
        const posted = stage === task.stage && requestedThisVisit(task)
        const locked = finished
          ? 'This Task has finished'
          : (required ??
            (mergesHere(stage) && mergesHere(task.stage)
              ? 'Merge has started'
              : workflow.order.indexOf(stage) < position
                ? 'Stage already passed'
                : posted
                  ? 'Sign-off has been requested; answer it in the thread'
                  : undefined))
        const inherited = required !== undefined || workflow.settings.stages[stage]?.gate === true
        const chosen = required !== undefined || (overrides[stage] ?? inherited)
        const atMerge = mergesHere(stage) && mergesHere(task.stage)
        const overnight =
          chosen &&
          required === undefined &&
          kept === undefined &&
          !finished &&
          !posted &&
          (atMerge && skippedThisVisit(task)
            ? true
            : overnightMode && workflow.order.indexOf(stage) >= position)
        return {
          stage,
          inherited,
          effective: chosen && !overnight,
          required: required !== undefined,
          ...(overrides[stage] !== undefined && { override: overrides[stage] }),
          ...(overnight && { overnight: true as const }),
          ...(locked && { locked }),
        }
      })
    return {
      overrides,
      rows: list,
      revision: JSON.stringify({ stage: task.stage, overrides, rows: list }),
    }
  }

  function forget(taskId: string): void {
    mergeGuards.delete(taskId)
  }

  return {
    access,
    guard,
    workflowFor,
    stillCovers,
    commitsToCover,
    requested,
    approved,
    on,
    markSkipped,
    markKept,
    rows,
    forget,
  }
}
