import type { ResolveFailureRequest, Run, Task, TaskLead } from '@ted/protocol'
import { shortReference } from '@ted/protocol/reference'
import { mergesHere, validates } from '@ted/protocol/stage'
import { RequestError } from '../errors.ts'
import * as git from '../git.ts'
import { redactSecrets } from '../redact.ts'
import { worktreeFileScope } from '../regular-file.ts'
import type { RunManager } from '../runs/run-manager.ts'
import type { StoredFactory, StoredTask, TedStore } from '../store/index.ts'
import { messageOf } from '../text.ts'
import type { WorkflowSettings } from '../workflow/check.ts'
import type { WorkflowResolution } from '../workflow/workflows.ts'
import { type BaseConflict, fenced, found, listed } from './base-conflict.ts'
import type { createTaskExecution } from './execution.ts'
import { type createFailureCases, failureText } from './failure-cases.ts'
import { type Hierarchy, unmergedBlockers } from './hierarchy.ts'
import type { InFlight } from './in-flight.ts'
import type { createMergeWatcher } from './merge-watcher.ts'
import { factoryRepos, repoEntry, sameRepo } from './repos.ts'
import { oneLine } from './review-rounds.ts'
import type { SubAgents } from './sub-agents.ts'
import type { createValidation } from './validation.ts'

interface FailureRepairOptions {
  store: TedStore
  find: (id: string) => StoredTask
  factoryOf: (task: Task) => StoredFactory
  taskWorkflow: (task: StoredTask, options?: { fetch: false }) => Promise<WorkflowResolution>
  resolveWorkflow: (
    factory: StoredFactory,
    options: { fetch: false },
  ) => Promise<WorkflowResolution>
  leadFrom: (settings?: WorkflowSettings) => TaskLead
  drafts: (id: string) => string[]
  removingFactories: ReadonlySet<string>
  taskTree: Pick<Hierarchy, 'wouldCycle'>
  failures: Pick<ReturnType<typeof createFailureCases>, 'get' | 'obligations' | 'pendingDecision'>
  validation: Pick<ReturnType<typeof createValidation>, 'pendingRepair' | 'enter'>
  mergeWatcher: Pick<ReturnType<typeof createMergeWatcher>, 'watch'>
  execution: Pick<ReturnType<typeof createTaskExecution>, 'local'>
  inFlight: Pick<InFlight, 'is'>
  setChecking: (id: string, on: boolean) => void
  untilChecksIdle: (id: string) => Promise<void>
  recoverTask: (id: string, what: string, work: () => Promise<void>) => void
  inBackground: (what: string, work: () => Promise<void>) => void
  refreshFailureCards: (id: string) => void
  stopForBlockers: (id: string) => Promise<void>
  worktreesDir: string
  signal: AbortSignal
  runs: Pick<RunManager, 'stop'>
  subAgents: Pick<SubAgents, 'dropFor'>
  wake: () => void
}

export function createFailureRepairs({
  store,
  find,
  factoryOf,
  taskWorkflow,
  resolveWorkflow,
  leadFrom,
  drafts,
  removingFactories,
  taskTree,
  failures,
  validation,
  mergeWatcher,
  execution,
  inFlight,
  setChecking,
  untilChecksIdle,
  recoverTask,
  inBackground,
  refreshFailureCards,
  stopForBlockers,
  worktreesDir,
  signal,
  runs,
  subAgents,
  wake,
}: FailureRepairOptions) {
  const repairHandOffs = new Map<string, string>()

  function requireUnchanged(task: StoredTask, current: StoredTask) {
    if (
      current.archived ||
      current.stopped ||
      current.stage !== task.stage ||
      inFlight.is(task.id, 'checking') ||
      removingFactories.has(task.factoryId)
    )
      throw new RequestError(409, 'the Task changed while preparing the repair; try again')
  }

  async function waitForRepair(task: StoredTask, id: string, input: ResolveFailureRequest) {
    if (input.repair?.kind === 'new')
      input = {
        ...input,
        repair: {
          ...input.repair,
          title: failureText(input.repair.title),
          description: failureText(input.repair.description),
        },
      }
    if (input.reason) input = { ...input, reason: failureText(input.reason) }
    const value = failures.get(task, id)
    id = value.id
    const prior = value.resolutions.find((r) => r.requestId === input.requestId)
    if (prior) {
      if (
        prior.resolution !== 'repair' ||
        JSON.stringify(prior.repair) !== JSON.stringify(input.repair)
      )
        throw new RequestError(409, 'this failure decision already has a different answer')
      await finishRepairWait(task.id)
      return failures.get(find(task.id), id)
    }
    if (!(validates(task.stage) || mergesHere(task.stage)) || task.archived || task.stopped)
      throw new RequestError(409, 'repair decisions require an active Validate or Merge Task')
    if (inFlight.is(task.id, 'checking'))
      throw new RequestError(409, 'wait for the running checks before choosing a repair')
    await failures.obligations(task)
    const current = find(task.id)
    if (failures.get(current, id).resolutions.some((r) => r.requestId === input.requestId))
      return waitForRepair(current, id, input)
    requireUnchanged(task, current)
    const pending = failures.pendingDecision(current, id, input.requestId)
    const selection = input.repair
    if (!selection) throw new RequestError(400, 'choose an existing or new repair Task')
    const note = `Waiting for REPAIR_TASK_REFERENCE to merge. Original failure: ${shortReference(pending.value.id)}. Tested context: ${pending.decision.contextId ? shortReference(pending.decision.contextId) : 'unknown'}. The failure remains unresolved. Keep this Stage and worktree; incorporate the merged repair before fresh validation. Removing a blocker without merging requires explicit Resume and does not pass validation.`
    const previous = store.latestBrief(task.id)?.text
    const brief = previous?.includes('## Current state')
      ? previous.replace('## Current state', `## Current state\n\n${note}\n`)
      : `## Goal\n${task.title}\n\n## Decisions so far\nThe user approved waiting for a separate repair.\n\n## Current state\n${note}\n\n## Open questions\nThe original failure requires fresh verification.\n\n## Next step\nWait for the repair to merge, then incorporate it and revalidate.`
    const approval = { failure: pending.value, request: input, brief, drafts: drafts(task.id) }
    if (selection.kind === 'existing') {
      const repair = find(selection.taskId)
      if (repair.factoryId !== task.factoryId || repair.archived || repair.stage === 'done')
        throw new RequestError(409, 'choose an open repair Task in the same Factory')
      if (repair.id === task.id || taskTree.wouldCycle(repair.id, task.id))
        throw new RequestError(409, 'this repair would create a blocker cycle')
      store.approveRepair(approval, repair)
    } else {
      const resolution = await resolveWorkflow(factoryOf(task), { fetch: false })
      const current = find(task.id)
      if (failures.get(current, id).resolutions.some((r) => r.requestId === input.requestId))
        return waitForRepair(current, id, input)
      requireUnchanged(task, current)
      failures.pendingDecision(current, id, input.requestId)
      await store.createTask({
        factoryId: task.factoryId,
        title: failureText(selection.title),
        description: failureText(selection.description),
        lead: { ...leadFrom(resolution.workflow.settings), effortMode: 'stage' },
        repairApproval: {
          ...approval,
          ...(selection.start && {
            startStage: resolution.workflow.next('backlog'),
          }),
        },
      })
    }
    await store.persisted()
    await finishRepairWait(task.id)
    return failures.get(find(task.id), id)
  }

  async function incorporateRepairs(
    task: StoredTask,
    mode: 'lead-starting' | 'lead-live' | 'after-hand-off',
  ): Promise<boolean> {
    if (mode === 'lead-starting') repairHandOffs.delete(task.id)
    let incorporated = false
    for (const value of store.failures.list(task.id)) {
      const decision = value.resolutions.at(-1)
      if (value.verifications?.length || decision?.resolution !== 'repair' || !decision.repairTask)
        continue
      const progress = value.repairProgress?.findLast((p) => p.requestId === decision.requestId)
      if (progress) {
        try {
          for (const repo of task.repos.filter(
            (r) => !r.removed && r.pullRequest?.state !== 'merged',
          )) {
            await worktreeFileScope(worktreesDir, repo.worktree)
            const recorded = progress.repos.find((r) => sameRepo(r.repo, repo.repo))
            if (
              !recorded ||
              !(await git.isAncestor(
                repo.worktree,
                recorded.head,
                await git.headCommit(repo.worktree),
              ))
            )
              throw new Error(`The recorded repair is missing from ${repo.repo}’s worktree`)
          }
          await taskWorkflow(find(task.id))
          incorporated = true
          continue
        } catch (error) {
          repairNotice(
            task.id,
            decision.repairTask.id,
            `incorporation could not be confirmed: ${redactSecrets(messageOf(error))}. Restore the incorporated revision before retrying validation.`,
          )
          store.stopTask(task.id, { runs: find(task.id).runs.length, why: 'repair-incorporation' })
          await stopRepairLead(task.id)
          await store.persisted()
          throw error
        }
      }
      const repair = store.getTask(decision.repairTask.id)
      if (!repair || !store.isMerged(repair.id)) {
        repairNotice(
          task.id,
          decision.repairTask.id,
          'has not merged. Reassess the failure or select another repair; no repair was incorporated.',
        )
        continue
      }
      const resolution = await taskWorkflow(find(task.id), { fetch: false })
      const factory = factoryOf(task)
      const entries = factoryRepos(resolution.workflow, factory)
      const prepared: {
        repo: (typeof task.repos)[number]
        head: string
        commit: string
        onto: string
      }[] = []
      try {
        for (const repo of task.repos.filter(
          (r) => !r.removed && r.pullRequest?.state !== 'merged',
        )) {
          await worktreeFileScope(worktreesDir, repo.worktree)
          const entry = repoEntry(entries, repo)
          if (!entry) throw new Error(`No Factory settings for ${repo.repo}`)
          const base = repo.pullRequest?.base ?? entry.baseBranch ?? factory.defaultBranch
          const onto = await git.fetchBranch(repo.worktree, { url: entry.cloneUrl, branch: base })
          const repaired = repair.repos.find(
            (r) => !r.removed && r.repo.toLowerCase() === repo.repo.toLowerCase(),
          )
          if (repaired) {
            const repairHead = repaired.pullRequest?.signedOff ?? repaired.pushed?.commit
            if (!repairHead)
              throw new Error(`The merged repair’s commit for ${repo.repo} is unavailable`)
            const contains = await git.isAncestor(repo.worktree, repairHead, onto)
            if (!contains) {
              const from = await git.mergeBase(repo.worktree, repairHead, onto)
              const tree = await git.replayedTree(repo.worktree, { from, to: repairHead, onto })
              if (tree !== (await git.treeOf(repo.worktree, onto)))
                throw new Error(
                  `The target branch of ${repo.repo} does not yet contain the merged repair`,
                )
            }
          }
          try {
            prepared.push({ repo, onto, ...(await git.prepareIncorporation(repo.worktree, onto)) })
          } catch (error) {
            if (
              error instanceof git.IncorporationConflictError ||
              error instanceof git.UncommittedChangesError
            )
              throw new HeldRepo({
                name: repo.name,
                base,
                tip: onto,
                worktree: repo.worktree,
                files: error.files,
                conflict: error instanceof git.IncorporationConflictError,
              })
            throw error
          }
        }
        const current = store.getTask(task.id)
        if (!current || current.archived || current.stopped || signal.aborted) return false
        if (unmergedBlockers(store, task.id).length > 0) {
          store.waitForBlockers(task.id)
          throw new Error(
            'The Task is blocked again; wait for its blockers before incorporating the repair',
          )
        }
        for (const plan of prepared) {
          await worktreeFileScope(worktreesDir, plan.repo.worktree)
          if ((await git.headCommit(plan.repo.worktree)) !== plan.head)
            throw new Error('The worktree changed while incorporating the repair; try again')
          await git.moveBranchTo(plan.repo.worktree, plan.commit)
        }
        await taskWorkflow(find(task.id))
        const repos = prepared.map((p) => ({ repo: p.repo.repo, head: p.commit, onto: p.onto }))
        const previous = value.repairProgress?.findLast((p) => p.requestId === decision.requestId)
        if (JSON.stringify(previous?.repos) !== JSON.stringify(repos)) {
          store.failures.save(
            {
              ...value,
              repairProgress: [
                ...(value.repairProgress ?? []),
                {
                  requestId: decision.requestId,
                  at: new Date().toISOString(),
                  repos,
                },
              ],
            },
            'repair',
          )
          repairNotice(
            task.id,
            repair.id,
            'merged and was incorporated. Fresh validation is required; the original execution remains failed.',
          )
        }
        await failures.obligations(find(task.id))
        incorporated = true
        refreshFailureCards(task.id)
      } catch (error) {
        const current = store.getTask(task.id)
        if (!current || current.archived || signal.aborted) return false
        const multiRepo = task.repos.filter((r) => !r.removed).length > 1
        if (error instanceof HeldRepo && mode === 'lead-starting') {
          const { held } = error
          const where = multiRepo ? ` in ${held.name}` : ''
          const files = held.files.length > 0 ? ` in ${fileList(held.files)}` : ''
          const [what, asked] = held.conflict
            ? [
                `it conflicts with this Task${where}`,
                `Ted asked the Task Lead to merge ${held.base} into the Task’s branch${where}, resolve the conflict and commit; fresh validation runs after that.`,
              ]
            : [
                `the worktree${where} has uncommitted changes`,
                'Ted asked the Task Lead to commit them if they are its own work, or say why not; Ted then tries again.',
              ]
          repairNotice(
            task.id,
            repair.id,
            `merged, but ${what}${files}. ${asked}`,
            `merged, but ${what}. ${asked}`,
          )
          store.holdLeadMessage(
            task.id,
            held.conflict
              ? repairConflictHandOff(repair, held, multiRepo)
              : repairUncommittedHandOff(repair, held, multiRepo),
          )
          repairHandOffs.set(task.id, new Date().toISOString())
          await store.persisted()
          return false
        }
        const [explanation, forBrief] =
          error instanceof HeldRepo
            ? heldText(error.held, multiRepo, mode === 'after-hand-off')
            : [
                `merged, but incorporation is held: ${redactSecrets(messageOf(error))}. Resolve this before validation and use Resume to try again.`,
              ]
        repairNotice(task.id, repair.id, explanation, forBrief)
        store.stopTask(task.id, { runs: find(task.id).runs.length, why: 'repair-incorporation' })
        await stopRepairLead(task.id)
        await store.persisted()
        throw error
      }
    }
    await store.persisted()
    return incorporated
  }

  function awaitsIncorporation(taskId: string): boolean {
    return store.failures.list(taskId).some((value) => {
      const decision = value.resolutions.at(-1)
      return (
        decision?.resolution === 'repair' &&
        decision.repairTask !== undefined &&
        !value.verifications?.length &&
        !value.repairProgress?.some((p) => p.requestId === decision.requestId) &&
        store.isMerged(decision.repairTask.id)
      )
    })
  }

  function refuseDuringRepairHandOff(task: StoredTask): void {
    if (repairHandOffs.has(task.id))
      throw new RequestError(
        409,
        `Ted is waiting for you to finish what it asked about the merged repair in ${task.displayId}’s worktree: merge and commit, or commit your own uncommitted changes. End your turn when that is committed, or after saying why you can’t with \`ted comment\`; Ted then brings the repair in and runs the checks itself.`,
      )
  }

  async function stopRepairLead(taskId: string) {
    subAgents.dropFor(taskId)
    if (store.heldRuns().some((h) => h.taskId === taskId)) store.releaseTaskRun(taskId)
    await Promise.all(find(taskId).runs.map((run) => runs.stop(run.id)))
    wake()
  }

  async function finishRepairWait(taskId: string) {
    if (store.getTask(taskId)?.waitsForBlockers) await stopRepairLead(taskId)
  }

  const reopened =
    'The failure it was meant to repair needs a decision again, and if the same check fails again, the new failure replaces it.'

  function blockerRemoved(taskId: string, blockerId: string, action?: string) {
    const reason =
      action === undefined
        ? `was unblocked without merging. ${reopened} The next Task Lead Run reassesses the failure.`
        : `was ${action} without merging. ${reopened} Its blocker was removed. The next Task Lead Run reassesses the failure.`
    repairNotice(taskId, blockerId, reason)
  }

  function repairNotice(
    taskId: string,
    blockerId: string,
    explanation: string,
    forBrief = explanation,
  ): void {
    const repair = store.failures
      .list(taskId)
      .flatMap((f) => f.resolutions)
      .find((r) => r.repairTask?.id === blockerId)?.repairTask
    if (!repair) return
    const body = `${repair.displayId} (“${repair.title}”) ${explanation} The original failure remains unresolved; this does not mean validation passed.`
    if (store.listComments(taskId).some((c) => c.author.kind === 'ted' && c.body === body)) return
    store.postComment({ taskId, author: { kind: 'ted' }, title: 'Repair Task changed', body })
    const brief = store.latestBrief(taskId)?.text
    if (brief)
      store.writeBrief({
        taskId,
        text: brief.replace(
          '## Current state',
          `## Current state\n\n${body.replace(explanation, forBrief)}\n`,
        ),
      })
  }

  function scheduleRepairChecks(
    taskId: string,
    mode: 'lead-live' | 'after-hand-off' = 'lead-live',
  ): void {
    const task = find(taskId)
    if (
      (mode === 'lead-live' && repairHandOffs.has(taskId)) ||
      inFlight.is(taskId, 'checking') ||
      task.archived ||
      task.stopped ||
      task.waitsForBlockers ||
      !(validates(task.stage) || mergesHere(task.stage)) ||
      (mode === 'lead-live' && !validation.pendingRepair(task))
    )
      return
    setChecking(taskId, true)
    recoverTask(taskId, `revalidate ${task.displayId} after its repair`, async () => {
      try {
        await execution.local(taskId)
        if (!(await incorporateRepairs(find(taskId), mode))) return
        const current = find(taskId)
        if (current.archived || current.stopped || current.waitsForBlockers) return
        if (validates(current.stage)) await validation.enter(taskId)
        else if (mergesHere(current.stage)) mergeWatcher.watch(taskId)
      } finally {
        setChecking(taskId, false)
      }
    })
  }

  function leadTurnEnded(run: Run, at?: string): void {
    if (run.taskId === undefined) return
    const since = repairHandOffs.get(run.taskId)
    const task = store.getTask(run.taskId)
    if (since === undefined || task?.leadRunId !== run.id || (at !== undefined && at < since))
      return
    repairHandOffs.delete(task.id)
    inBackground(`bring the repair into ${task.displayId} after its Task Lead’s turn`, async () => {
      while (inFlight.is(task.id, 'checking')) await untilChecksIdle(task.id)
      scheduleRepairChecks(task.id, 'after-hand-off')
    })
  }

  function recover() {
    for (const task of store.listTasks()) {
      const lead = task.leadRunId && store.getRun(task.leadRunId)
      if (!lead || lead.state === 'finished') continue
      if (!awaitsIncorporation(task.id)) scheduleRepairChecks(task.id)
      else if (lead.state === 'idle') scheduleRepairChecks(task.id, 'after-hand-off')
      else repairHandOffs.set(task.id, new Date().toISOString())
    }
  }

  function recoverBlockedLead(taskId: string) {
    inBackground('stop a blocked Task Lead', async () => {
      const current = find(taskId)
      const repair = store.failures
        .list(taskId)
        .some((f) => f.resolutions.at(-1)?.resolution === 'repair')
      if (current.stopped && repair) await stopRepairLead(taskId)
      else if (current.waitsForBlockers && repair) await finishRepairWait(taskId)
      else await stopForBlockers(taskId)
    })
  }

  async function beforeLeadStart(id: string) {
    return (await incorporateRepairs(find(id), 'lead-starting'))
      ? taskWorkflow(find(id), { fetch: false })
      : undefined
  }

  return {
    wait: waitForRepair,
    beforeLeadStart,
    resume: (id: string) => scheduleRepairChecks(id),
    leadTurnEnded,
    recover,
    recoverBlockedLead,
    blockerRemoved,
    refuseAdvance: refuseDuringRepairHandOff,
    forget(taskId: string) {
      repairHandOffs.delete(taskId)
    },
  }
}

interface RepairConflict extends BaseConflict {
  worktree: string
}

function repairConflictHandOff(
  repair: { displayId: string },
  conflict: RepairConflict,
  multiRepo: boolean,
): string {
  const where = multiRepo ? ` in the worktree for ${conflict.name}` : ''
  return [
    `The repair Task ${repair.displayId} merged into ${conflict.base}, but Ted couldn’t bring it into this Task’s branch because they conflict. ${found(conflict, multiRepo)}`,
    `Merge that commit into the Task’s branch${where} (\`git merge ${conflict.tip}\`), resolve the conflicts and commit the merge. Don’t run the checks or \`ted outcome advance\`: when the merge is committed, end your turn. Ted then brings the repair in and runs fresh validation; the original failure stays unresolved until it passes. If you can’t resolve the conflict, say why with \`ted comment\` and end your turn without committing; Ted then stops the Task for the user.`,
  ].join('\n\n')
}

function repairUncommittedHandOff(
  repair: { displayId: string },
  held: RepairConflict,
  multiRepo: boolean,
): string {
  const where = multiRepo ? ` for ${held.name}` : ''
  const count = held.files.length === 1 ? '1 file' : `${held.files.length} files`
  return [
    `The repair Task ${repair.displayId} merged into ${held.base}, but Ted couldn’t bring it into this Task’s branch because the worktree${where} has uncommitted changes. ${fenced(`${count} in the worktree${where} are not committed.`, held.files)}`,
    `If the changes are your own work for this Task, finish them and commit them (finish a merge if one is in progress). Never discard or reset them: they may be the user’s. If they aren’t yours, or you can’t commit them, say which and why with \`ted comment\` and end your turn without committing. Don’t run the checks or \`ted outcome advance\`: when you are done, end your turn. Ted then tries again to bring the repair in and runs fresh validation; if the changes are still there, Ted stops the Task for the user.`,
  ].join('\n\n')
}

function fileList(files: readonly string[]): string {
  const names = files
    .slice(0, listed)
    .map((file) => `\`${redactSecrets(oneLine(file)).replaceAll('`', "'")}\``)
  const more = files.length - names.length
  return more > 0 ? `${names.join(', ')} and ${more} more` : names.join(', ')
}

interface HeldIncorporation extends RepairConflict {
  conflict: boolean
}

class HeldRepo extends Error {
  readonly held: HeldIncorporation
  constructor(held: HeldIncorporation) {
    super(held.conflict ? 'The merged repair conflicts with this Task' : 'Uncommitted changes')
    this.held = held
  }
}

function heldText(
  held: HeldIncorporation,
  multiRepo: boolean,
  afterHandOff: boolean,
): [explanation: string, forBrief: string] {
  const where = multiRepo ? ` in ${held.name}` : ''
  const files = held.files.length > 0 ? ` in ${fileList(held.files)}` : ''
  const resume = 'Resume to have the Task Lead try again.'
  if (held.conflict) {
    const lead = afterHandOff ? ' The Task Lead didn’t resolve it.' : ''
    const steps = `${resume} Or merge ${held.base} (\`${held.tip.slice(0, 8)}\`) into the Task’s branch in its worktree${where} yourself, resolve the conflict and commit, then Resume.`
    return [
      `merged, but it still conflicts with this Task${where}${files}.${lead} ${steps}`,
      `merged, but it still conflicts with this Task${where}.${lead} ${steps}`,
    ]
  }
  const lead = afterHandOff ? ' The Task Lead left them uncommitted.' : ''
  const steps = `Ted can’t bring the repair in over them. ${resume} Or commit them yourself (finish the merge if one is in progress) or discard them, then Resume.`
  return [
    `merged, but the worktree${where} has uncommitted changes${files}.${lead} ${steps}`,
    `merged, but the worktree${where} has uncommitted changes.${lead} ${steps}`,
  ]
}
