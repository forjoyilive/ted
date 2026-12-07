import {
  type Comment,
  type GitHubWait,
  isTrackerClosedQuestion,
  isTrackerGroupAsk,
  type MergeMethod,
  type SendBackCause,
  type Task,
} from '@ted/protocol'
import { shortReference } from '@ted/protocol/reference'
import { type AgentStageId, mergesHere, stageWith } from '@ted/protocol/stage'
import { type Clock, clockWait } from '../clock.ts'
import { RequestError } from '../errors.ts'
import * as git from '../git.ts'
import { type Gh, GhError } from '../github/gh.ts'
import { redactSecrets } from '../redact.ts'
import type { StoredTask, TedStore } from '../store/index.ts'
import type { ResolvedWorkflow } from '../workflow/resolve.ts'
import { stageTitle } from '../workflow/workflow.ts'
import type { WorkflowResolution } from '../workflow/workflows.ts'
import { acceptedCiCase, unscoped } from './ci-failures.ts'
import { checkList } from './github-activity.ts'
import { unfinishedChildren } from './hierarchy.ts'
import type { InFlight } from './in-flight.ts'
import {
  acceptedFailing,
  chooseMethod,
  ciState,
  deleteBranch,
  disableAutoMerge,
  expectsCi,
  failingChecks,
  type MergeTarget,
  mergePullRequest,
  nextStep,
  type PullRequestRead,
  type RemoteCheck,
  type RemotePullRequest,
  rebasePullRequest,
  relevantChecks,
} from './merge.ts'
import type { PullRequestTarget } from './pull-requests.ts'
import { factoryRepos, repoEntry, sameRepo } from './repos.ts'
import { lastApproval, recordKept, recordSkipped, skippedSince, visitStart } from './sign-offs.ts'
import { lostFindings, type UnsignedChanges, unsignedChangesText } from './unsigned-changes.ts'

export type MergeCycle = 'done' | 'wait' | 'busy'
export type MergeMode = 'off' | 'lead' | 'gate' | 'merge' | 'canceled'
export type MergeWork = MergeTarget & { url: string; worktree: string }

export interface MergePort {
  find(id: string): StoredTask
  workflow(task: StoredTask): Promise<WorkflowResolution>
  resolve(task: StoredTask): Promise<WorkflowResolution>
  targets(task: StoredTask): Promise<PullRequestTarget[]>
  checks(id: string, resolution: WorkflowResolution): Promise<boolean>
  pendingRepair(task: StoredTask): boolean
  sendBack(
    task: StoredTask,
    resolution: WorkflowResolution,
    to: AgentStageId,
    findings: string,
    checkRunId?: string,
    options?: { counted?: boolean; cause?: SendBackCause },
  ): Promise<{ request?: Comment }>
  moveToDone(task: StoredTask, resolution: WorkflowResolution): Promise<void>
  postGate(
    task: StoredTask,
    ready: readonly { target: MergeWork; pr: RemotePullRequest }[],
  ): Promise<void>
  recordPullRequests(task: StoredTask, read: PullRequestRead): void
  requireObligations(task: StoredTask, read?: PullRequestRead): Promise<void>
  ciFailures?(id: string, read: PullRequestRead): Promise<void>
  acceptedCi?(id: string): ReadonlySet<string>
  publish(id: string): void
}

export interface MergeReads {
  next(options?: { now?: boolean }): Promise<PullRequestRead | undefined>
  kick(): void
}

export interface MergeWatcherOptions {
  store: TedStore
  gh: Gh | undefined
  clock: Clock
  ciStuckMs: { noChecks: number; pending: number }
  pollMs: number
  humanWaitMs: number
  inFlight: InFlight
  watch: MergeReads | undefined
  pullRequestWork: ReadonlyMap<string, Promise<void>>
  signal: AbortSignal
  inBackground(what: string, work: () => Promise<void>): void
  beforeMerge?: ((id: string) => Promise<void>) | undefined
  port: MergePort
}

export function createMergeWatcher(options: MergeWatcherOptions) {
  const { store, clock, ciStuckMs, port, watch } = options
  const tasks = options.inFlight
  const { find, postGate: postMergeGate, recordPullRequests, requireObligations } = port
  const holding = <T>(task: StoredTask, work: () => Promise<T>) => tasks.transition(task, work)
  const untilFree = (taskId: string) => tasks.untilFree(taskId, options.humanWaitMs)
  const readNow = () => watch?.next({ now: true }) ?? Promise.resolve(undefined)
  const waits = new Map<string, AbortController>()
  const urgent = new Set<string>()
  let closed = false
  const rebaseAsked = new Map<string, { from: string; to: string }>()
  const autoMergeTried = new Set<string>()
  const cycles = new Map<string, Promise<MergeCycle>>()
  const held = new Map<string, string>()
  const needsSignOff = (target: MergeWork, why: string) =>
    `${why} Ted merges only the commits the human signed off (${target.expectedHead || 'none recorded'} on ${target.repo}#${target.number}). Bring the Task back through Validate for a new sign-off.`
  const conflictSendBack = (taskId: string, target: MergeWork) =>
    mergeSendBack(taskId, conflictFindings(target), undefined, false, { cause: 'base-conflict' })
  const mergeChecks = port.checks

  function watched(task: StoredTask | undefined): task is StoredTask {
    if (!task || task.archived) return false
    if (mergesHere(task.stage)) return true
    return (
      task.stage === 'done' &&
      task.repos.some(
        (r) =>
          !r.removed &&
          r.pullRequest !== undefined &&
          r.pullRequest.state !== 'merged' &&
          r.pullRequest.state !== 'closed',
      )
    )
  }

  function holdsMerge(taskId: string): boolean {
    return store
      .listComments(taskId)
      .some(
        (c) =>
          c.kind !== 'note' &&
          c.answer === undefined &&
          !isCiStuck(c) &&
          !isTrackerClosedQuestion(c) &&
          !isTrackerGroupAsk(c),
      )
  }

  function watchMerge(taskId: string): void {
    if (tasks.is(taskId, 'merging') || closed) return
    const watchDone = tasks.mark(taskId, 'merging')
    const name = find(taskId).displayId
    const canWatch = () => {
      const current = store.getTask(taskId)
      return (
        !current?.stopped &&
        !tasks.busy(taskId, ['checking', 'hierarchy']) &&
        !unfinishedChildren(store, taskId)
      )
    }
    const canAct = () => canWatch() && !holdsMerge(taskId)
    options.inBackground(`merge ${name}’s pull requests`, async () => {
      try {
        let soon = true
        let busy = 0
        while (!closed) {
          if (!watched(store.getTask(taskId))) return
          await options.pullRequestWork.get(taskId)
          let next: MergeCycle = 'wait'
          let read: PullRequestRead | undefined
          if (canWatch() && watch) {
            read = await watch.next({ now: urgent.delete(taskId) || soon })
            if (closed || !watched(store.getTask(taskId))) return
          }
          const current = store.getTask(taskId)
          const repair =
            current &&
            !current.stopped &&
            !tasks.is(taskId, 'checking') &&
            port.pendingRepair(current)
          const onlyMergedOutside = !canAct() && !repair
          const publishing = await unpublished(taskId)
          if (publishing !== undefined) {
            if (publishing.kind === 'lost' && canAct()) {
              next = await mergeSendBack(taskId, publishing.findings, undefined, true)
            } else if (publishing.kind === 'publish' && canWatch()) {
              port.publish(taskId)
            }
          } else if (canWatch() || repair) {
            try {
              next = await cycle(taskId, read, { onlyMergedOutside })
            } catch (error) {
              if (error instanceof RequestError && error.status === 409) next = 'busy'
              else {
                console.error(
                  `couldn’t merge ${name}’s pull requests:`,
                  redactSecrets(textOf(error)),
                )
                next = 'wait'
              }
            }
          }
          if (next === 'done') return
          busy = next === 'busy' ? busy + 1 : 0
          // A Task that stays busy is tried again a little later each time and, after the
          // third try, with the next scheduled read, so it can’t ask GitHub in a tight loop.
          soon = busy > 0 && busy <= 3
          if (next === 'busy' || read === undefined) {
            const wait =
              next === 'busy' ? Math.min(100 * 2 ** (busy - 1), options.pollMs) : options.pollMs
            const wake = new AbortController()
            waits.set(taskId, wake)
            try {
              await clockWait(clock, wait, AbortSignal.any([options.signal, wake.signal]))
            } finally {
              waits.delete(taskId)
            }
          }
        }
      } finally {
        watchDone()
      }
    })
  }

  async function unpublished(
    taskId: string,
  ): Promise<{ kind: 'publish' } | { kind: 'lost'; findings: string } | undefined> {
    const task = store.getTask(taskId)
    if (!options.gh || !task || !mergesHere(task.stage)) return undefined
    const since = visitStart(store, task)
    const chosenAny = task.repos.some(
      (r) => !r.removed && store.chosenMergeCommit(task.id, r.name, since) !== undefined,
    )
    if (!chosenAny) return undefined
    const targets = await port.targets(task)
    let pending = false
    for (const target of targets) {
      const repo = task.repos.find((r) => r.name === target.name)
      if (!repo || repo.pullRequest?.state === 'merged') continue
      const chosen = store.chosenMergeCommit(task.id, repo.name, since)
      if (chosen === undefined) continue
      if (chosen === null) {
        return {
          kind: 'lost',
          findings: lostFindings(repo.repo, await unsignedChanges(task, repo, target.base)),
        }
      }
      const published =
        repo.pushed !== undefined &&
        repo.pushed.at >= since &&
        !repo.pushFailed &&
        repo.pullRequest?.state === 'ready'
      if (published) continue
      const ahead = await git
        .commitsAhead(repo.worktree, `origin/${target.base}`, chosen)
        .catch(() => 1)
      if (ahead > 0) pending = true
    }
    return pending ? { kind: 'publish' } : undefined
  }

  async function unsignedChanges(
    task: StoredTask,
    repo: StoredTask['repos'][number],
    base: string,
  ): Promise<UnsignedChanges> {
    const approval = lastApproval(store, task)
    const signedOff = approval && store.gateRequestCommit(task.id, approval.id, repo.name)
    const commits =
      signedOff === undefined
        ? []
        : await git
            .headCommit(repo.worktree)
            .then((head) => git.commitSubjects(repo.worktree, signedOff, head))
            .catch(() => [])
    const files = await git
      .workingChanges(repo.worktree, `origin/${base}`, { untracked: false })
      .then((changes) => changes.files.filter((f) => f.uncommitted).map((f) => f.path))
      .catch(() => [])
    return { signedOff, commits, files }
  }

  async function mergeTargets(
    task: StoredTask,
    resolution: WorkflowResolution,
  ): Promise<MergeWork[]> {
    const open = task.repos.filter(
      (r) => !r.removed && r.pullRequest !== undefined && r.pullRequest.state !== 'merged',
    )
    if (open.length === 0) return []
    const methods = resolution.workflow.settings.repos ?? []
    const factory = store.getFactory(task.factoryId)
    if (!factory) throw new RequestError(409, `${task.displayId}’s Factory has no repo`)
    const order = factoryRepos(resolution.workflow, factory)
    const rank = (repo: string) => {
      const i = order.findIndex((e) => sameRepo(e.repo, repo))
      return i === -1 ? order.length : i
    }
    const targets = (await port.targets(task)).sort((a, b) => rank(a.repo) - rank(b.repo))
    const written = commitTitlesOn(resolution.workflow)
      ? store.pullRequestTitle(task.id)
      : undefined
    const message = written && {
      subject: written.title,
      ...(written.body !== undefined && { body: written.body }),
    }
    return targets.flatMap((target) => {
      const repo = open.find((r) => r.name === target.name)
      const pr = repo?.pullRequest
      if (!repo || !pr) return []
      const method = methods.find((m) => m.name === target.name)?.merge_method ?? 'squash'
      return [
        {
          ...target,
          number: pr.number,
          expectedHead: pr.signedOff ?? '',
          hasCi: expectsCi(repoEntry(order, repo)?.pullRequestCi, repo.pushed),
          // SAFETY: Workflow checks reject a merge_method other than squash, merge or rebase.
          method: method as MergeMethod,
          ...(message && { message }),
        },
      ]
    })
  }

  async function mergeSendBack(
    taskId: string,
    findings: string,
    checkRunId?: string,
    toValidate = false,
    sendOptions: { counted?: boolean; cause?: SendBackCause } = {},
  ): Promise<MergeCycle> {
    const task = find(taskId)
    if (!mergesHere(task.stage)) return 'done'
    const split = mergeSplit(task)
    if (split && !task.statuses.includes('partly-merged')) {
      store.mergeStoppedPartway(taskId, split)
    }
    const told = split ? `${findings}\n\n${partwayFindings(split)}` : findings
    const resolution = await port.workflow(find(task.id))
    const { stages } = resolution.workflow
    const to =
      toValidate && stages.includes(stageWith('validates'))
        ? stageWith('validates')
        : stageWith('handOff')
    if (!stages.includes(to)) {
      console.error(`couldn’t send ${task.displayId} back to ${stageTitle(to)}: it’s off`)
      return 'wait'
    }
    if (tasks.is(taskId, 'transition')) return 'busy'
    const outcome = await holding(task, () =>
      port.sendBack(find(taskId), resolution, to, told, checkRunId, sendOptions),
    )
    return outcome.request ? 'wait' : 'done'
  }

  async function finishMerge(taskId: string): Promise<MergeCycle> {
    const task = find(taskId)
    if (!mergesHere(task.stage)) return 'done'
    if (tasks.is(taskId, 'transition')) return 'busy'
    const resolution = await port.workflow(find(task.id))
    await holding(task, async () => {
      const current = find(taskId)
      if (mergesHere(current.stage)) await port.moveToDone(current, resolution)
    })
    return 'done'
  }

  async function ciBlocked(
    taskId: string,
    target: MergeWork,
    checks: readonly RemoteCheck[],
  ): Promise<void> {
    const keys = new Set(checks.map((check) => check.identity))
    const cases = store.failures
      .list(taskId)
      .filter(acceptedCiCase)
      .filter((value) => keys.has(value.source.attempt))
    if (cases.length === 0) return
    const body = `You accepted ${cases.length === 1 ? 'a failed CI check' : `${cases.length} failed CI checks`} on ${target.repo}#${target.number} (${cases.map((value) => `failure ${shortReference(value.id)}`).join(', ')}), but GitHub still won’t merge the pull request. Accepting a failure in Ted never overrides GitHub’s own rules. Ted merges once GitHub allows it: rerun the check on GitHub so it passes, or change the branch rule that requires it. Until then the Task waits at Merge.`
    if (
      store
        .listComments(taskId)
        .some((comment) => comment.author.kind === 'ted' && comment.body === body)
    )
      return
    store.postComment({
      taskId,
      author: { kind: 'ted' },
      title: 'GitHub still blocks this merge',
      body,
    })
    await store.persisted()
  }

  function setWait(taskId: string, name: string, on: GitHubWait | undefined): void {
    const repo = find(taskId).repos.find((r) => r.name === name)
    if (repo?.pullRequest && repo.pullRequest.waiting !== on) {
      store.pullRequestWaiting(taskId, name, on)
    }
  }

  function clearSignIn(taskId: string, read: PullRequestRead | undefined): void {
    if (!read) return
    for (const repo of store.getTask(taskId)?.repos ?? []) {
      const pr = repo.pullRequest
      if (
        pr?.waiting === 'sign-in' &&
        pr.state !== 'merged' &&
        read.pulls.has(`${taskId}:${repo.name}`)
      )
        store.pullRequestWaiting(taskId, repo.name, undefined)
    }
  }

  async function obligations(taskId: string, read?: PullRequestRead): Promise<void> {
    try {
      await requireObligations(find(taskId), read)
      held.delete(taskId)
      store.setMergeHeld(taskId, undefined)
    } catch (error) {
      const why = redactSecrets(textOf(error))
      store.setMergeHeld(taskId, why)
      if (held.get(taskId) !== why) {
        held.set(taskId, why)
        console.error(`${store.getTask(taskId)?.displayId ?? taskId}’s merge is waiting: ${why}`)
      }
      throw error
    }
  }

  async function adoptRebase(
    task: StoredTask,
    target: MergeWork,
    head: string,
  ): Promise<MergeCycle> {
    rebaseAsked.delete(`${task.id}:${target.name}`)
    const signedOff = target.expectedHead
    const fetched = await git.fetchBranch(target.worktree, {
      url: target.url,
      branch: target.branch,
      haves: [signedOff],
    })
    const baseTip = await git.fetchBranch(target.worktree, {
      url: target.url,
      branch: target.base,
      haves: [signedOff],
    })
    const oldBase = await git.mergeBase(target.worktree, signedOff, baseTip)
    const pureRebase =
      fetched === head &&
      (await git.isAncestor(target.worktree, baseTip, head)) &&
      (await git.replayedTree(target.worktree, {
        from: oldBase,
        to: signedOff,
        onto: baseTip,
      })) === (await git.treeOf(target.worktree, head))
    if (!pureRebase) {
      return mergeSendBack(
        task.id,
        needsSignOff(
          target,
          `The branch on GitHub after Ted’s rebase isn’t the signed-off work rebased onto ${target.base}.`,
        ),
        undefined,
        true,
      )
    }
    const worktreeHead = await git.headCommit(target.worktree)
    if (worktreeHead !== signedOff) {
      const commits = await git
        .commitSubjects(target.worktree, signedOff, worktreeHead)
        .catch((): string[] => [])
      return mergeSendBack(
        task.id,
        `${needsSignOff(
          target,
          `The worktree for ${target.name} has commits that weren’t signed off.`,
        )}\n\n${unsignedChangesText({ signedOff, commits, files: [] })}`,
        undefined,
        true,
      )
    }
    await git.moveBranchTo(target.worktree, head)
    store.branchRebased(task.id, target.name, { commit: head, onto: target.base })
    return 'busy'
  }

  async function enableAutoMerge(
    gh: Gh,
    task: StoredTask,
    target: MergeWork,
    pr: RemotePullRequest,
  ): Promise<void> {
    const key = `${task.id}:${target.name}:${target.expectedHead}`
    const method = chooseMethod(target.method, pr.allowed)
    if (!method || autoMergeTried.has(key)) return
    try {
      await holding(find(task.id), async () => {
        await obligations(task.id)
        autoMergeTried.add(key)
        await mergePullRequest(gh, target, method, { auto: true })
        store.autoMergeEnabled(task.id, target.name, { method, requested: target.method })
        await store.persisted()
      })
    } catch (error) {
      if (error instanceof RequestError && error.status === 409) return
      console.error(
        `couldn’t turn on auto-merge for ${target.repo}#${target.number}:`,
        redactSecrets(textOf(error)),
      )
    }
  }

  async function removeMergedBranch(
    gh: Gh,
    target: Pick<MergeTarget, 'repo' | 'branch'>,
    pr: RemotePullRequest,
  ) {
    if (pr.deleteBranchOnMerge) return
    await deleteBranch(gh, target).catch((error: unknown) =>
      console.error(
        `couldn’t delete the branch ${target.branch} on ${target.repo}:`,
        redactSecrets(textOf(error)),
      ),
    )
  }

  function ciStuckQuestions(task: Task): Comment[] {
    const since = visitStart(store, task)
    return store.listComments(task.id).filter((c) => isCiStuck(c) && c.createdAt >= since)
  }

  function lastPushAt(task: Task): string {
    return task.repos
      .flatMap((r) => (r.removed || !r.pushed ? [] : [r.pushed.at]))
      .reduce(latest, visitStart(store, task))
  }

  function mergeAnyway(task: Task): boolean {
    const pushed = lastPushAt(task)
    return ciStuckQuestions(task).some(
      (c) =>
        c.createdAt >= pushed && c.answer?.kind === 'answered' && mergesWithoutCi(c.answer.choice),
    )
  }

  async function watchCi(
    task: StoredTask,
    waiting: readonly { target: MergeWork; pr: RemotePullRequest }[],
  ): Promise<void> {
    const asked = ciStuckQuestions(task)
    const open = asked.filter((c) => c.answer === undefined)
    if (waiting.length === 0) {
      const at = new Date().toISOString()
      for (const c of open) store.answerComment(c.id, { kind: 'withdrawn', at, ciReported: true })
      return
    }
    if (open.length > 0) return
    const pushed = lastPushAt(task)
    const answeredAt = asked
      .filter((c) => c.createdAt >= pushed)
      .flatMap((c) => (c.answer ? [c.answer.at] : []))
      .reduce(latest, '')
    const now = clock.now()
    const stuck = waiting.find(({ pr }) => {
      const from = answeredAt !== '' ? answeredAt : pushed
      const wait =
        answeredAt === '' && pr.checks.length === 0 ? ciStuckMs.noChecks : ciStuckMs.pending
      return now - Date.parse(from) >= wait
    })
    if (!stuck) return
    const { target, pr } = stuck
    const pending = relevantChecks(pr).filter((c) => c.state === 'pending')
    const requiredPending = pr.checks.some((c) => c.required && c.state === 'pending')
    const where = `${target.repo}#${target.number}`
    const required = task.repos
      .find((r) => r.name === target.name)
      ?.pushed?.ciSignals.includes('required-checks')
    const offerNoCi = pr.checks.length === 0 && !requiredPending && required !== true
    const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`
    const what =
      pr.checks.length === 0
        ? `No CI check has appeared on ${where} ${minutes(answeredAt === '' ? ciStuckMs.noChecks : ciStuckMs.pending)} after ${answeredAt === '' ? 'Ted pushed' : 'you said to keep waiting'}.`
        : `${checkList(pr, pending)} ${pending.length === 1 ? 'is' : 'are'} still queued or pending on ${where} after ${minutes(ciStuckMs.pending)}.`
    store.postComment({
      taskId: task.id,
      kind: 'question',
      author: { kind: 'ted' },
      purpose: { kind: 'ci-stuck' },
      title: pr.checks.length === 0 ? `CI hasn’t started on ${where}` : `CI is stuck on ${where}`,
      body: [
        what,
        `**${sendToLeadChoice}** sends the Task back to Work so the Task Lead can find out why. **${keepWaitingChoice}** waits another ${minutes(ciStuckMs.pending)}.${
          requiredPending
            ? ' A required check is still pending, so Ted can’t merge without it.'
            : ` **${mergeAnywayChoice}** merges without waiting for the checks.`
        }${
          offerNoCi
            ? ` **${noCiAgainChoice(target.name)}** merges now and saves “Pull request CI: None” for ${target.name} in Configuration, through a settings pull request Ted merges.`
            : ''
        }`,
      ].join('\n\n'),
      choices: [
        sendToLeadChoice,
        keepWaitingChoice,
        ...(requiredPending ? [] : [mergeAnywayChoice]),
        ...(offerNoCi ? [noCiAgainChoice(target.name)] : []),
      ],
    })
  }

  async function turnOffAutoMerge(taskId: string): Promise<string[]> {
    const gh = options.gh
    const stillOn: string[] = []
    for (const repo of find(taskId).repos) {
      const pr = repo.pullRequest
      if (repo.removed || !pr || pr.autoMerge === undefined || pr.state === 'merged') continue
      const where = `${repo.repo}#${pr.number}`
      if (!gh) {
        stillOn.push(where)
        continue
      }
      try {
        await disableAutoMerge(gh, { repo: repo.repo, number: pr.number })
        store.autoMergeDisabled(taskId, repo.name)
      } catch (error) {
        console.error(`couldn’t turn off auto-merge for ${where}:`, redactSecrets(textOf(error)))
        stillOn.push(where)
      }
    }
    return stillOn
  }

  function remoteOf(
    taskId: string,
    targets: readonly { name: string }[],
    read: PullRequestRead,
  ): Map<string, RemotePullRequest> {
    const found = new Map<string, RemotePullRequest>()
    for (const target of targets) {
      const key = `${taskId}:${target.name}`
      const host = read.hostOf.get(key)
      const failure = host === undefined ? undefined : read.failed.get(host)
      if (failure !== undefined) throw failure
      const pr = read.pulls.get(key)
      if (pr) found.set(target.name, pr)
    }
    return found
  }

  async function mergedOutside(
    taskId: string,
    read: PullRequestRead | undefined,
  ): Promise<boolean> {
    const opened = find(taskId).repos.filter((r) => !r.removed && r.pullRequest !== undefined)
    if (opened.length === 0) return false
    const open = opened.filter((r) => r.pullRequest?.state !== 'merged')
    if (open.length === 0) return true
    if (!read) return false
    let remote: Map<string, RemotePullRequest>
    try {
      remote = remoteOf(taskId, open, read)
    } catch {
      return false
    }
    if (!open.every((r) => remote.get(r.name)?.state === 'MERGED')) return false
    for (const repo of open) {
      const method = repo.pullRequest?.autoMerge
      rebaseAsked.delete(`${taskId}:${repo.name}`)
      store.pullRequestMerged(taskId, repo.name, {
        ...(method !== undefined && { method }),
        noCi: false,
        byTed: false,
      })
    }
    const gh = options.gh
    if (gh) {
      for (const repo of open) {
        const pr = remote.get(repo.name)
        if (pr) await removeMergedBranch(gh, repo, pr)
      }
    }
    return true
  }

  async function watchOnlyCycle(
    taskId: string,
    read: PullRequestRead | undefined,
    {
      markWaiting = true,
      deleteBranches = false,
    }: { markWaiting?: boolean; deleteBranches?: boolean } = {},
  ): Promise<MergeCycle> {
    const task = find(taskId)
    const open = task.repos.filter(
      (r) => !r.removed && r.pullRequest !== undefined && r.pullRequest.state !== 'merged',
    )
    if (open.length === 0) return mergesHere(task.stage) ? finishMerge(taskId) : 'done'
    if (!read) return 'wait'
    const targets = open.flatMap((r) =>
      r.pullRequest
        ? [
            {
              name: r.name,
              repo: r.repo,
              number: r.pullRequest.number,
              branch: r.branch,
              base: r.pullRequest.base,
              expectedHead: '',
              hasCi: false,
              method: 'squash' as const,
            },
          ]
        : [],
    )
    let remote: Map<string, RemotePullRequest>
    try {
      remote = remoteOf(taskId, targets, read)
    } catch (error) {
      if (needsSignIn(error)) {
        if (mergesHere(task.stage)) {
          for (const target of targets) setWait(taskId, target.name, 'sign-in')
        }
      }
      throw error
    }
    let left = 0
    for (const target of targets) {
      const pr = remote.get(target.name)
      if (pr?.state === 'MERGED') {
        store.pullRequestMerged(taskId, target.name, { noCi: false, byTed: false })
        if (deleteBranches && options.gh) await removeMergedBranch(options.gh, target, pr)
        continue
      }
      left++
      if (markWaiting && mergesHere(task.stage)) setWait(taskId, target.name, 'merge')
    }
    if (left > 0) return 'wait'
    return mergesHere(task.stage) ? finishMerge(taskId) : 'done'
  }

  async function mergeCycle(
    taskId: string,
    read: PullRequestRead | undefined,
    onlyMergedOutside: boolean,
  ): Promise<MergeCycle> {
    if (store.failures.list(taskId).length > 0) await untilFree(taskId)
    const task = find(taskId)
    if (tasks.is(taskId, 'transition')) return 'busy'
    if (task.stage === 'done') return watchOnlyCycle(taskId, read)
    if (mergesHere(task.stage) && !task.archived && (await mergedOutside(taskId, read)))
      return finishMerge(taskId)
    if (onlyMergedOutside) return 'wait'
    const resolution = await port.resolve(task)
    const mode = mergeMode(store, task, resolution.workflow)
    if (mode === undefined) return 'done'
    if (mode === 'canceled') {
      if ((await turnOffAutoMerge(taskId)).length > 0) return 'wait'
      return watchOnlyCycle(taskId, read, { markWaiting: false, deleteBranches: true })
    }
    if ((mode === 'gate' || mode === 'lead') && (await turnOffAutoMerge(taskId)).length > 0)
      return 'wait'
    if (mode !== 'off' && read && port.ciFailures) {
      await port.ciFailures(taskId, read)
      if (!mergesHere(find(taskId).stage)) return 'done'
    }
    if (mode !== 'off') {
      if (read) recordPullRequests(task, read)
      // Adopt our verified rebase before checking consent: the new remote head can
      // invalidate consent for the old revision before its local worktree moves.
      if (read && task.repos.some((repo) => rebaseAsked.has(`${taskId}:${repo.name}`))) {
        const targets = await mergeTargets(task, resolution)
        const remote = remoteOf(taskId, targets, read)
        for (const target of targets) {
          const asked = rebaseAsked.get(`${taskId}:${target.name}`)
          const pr = remote.get(target.name)
          if (!asked || asked.from !== target.expectedHead || !pr) continue
          const step = nextStep(target, pr, { mergeAnyway: mergeAnyway(task) })
          if (step.kind === 'changed' && asked.to === step.head)
            return adoptRebase(task, target, step.head)
        }
      }
      if (!(await mergeChecks(taskId, resolution))) return 'wait'
      const current = find(taskId)
      if (mergeMode(store, current, (await port.resolve(current)).workflow) !== mode) return 'busy'
    }
    if (holdsMerge(taskId)) return 'wait'
    if (store.failures.list(task.id).length > 0) {
      if (read) recordPullRequests(task, read)
      try {
        await holding(task, async () => {
          read = await readNow()
          await obligations(taskId, read)
        })
      } catch {
        return 'wait'
      }
    }
    if (mode === 'off') return watchOnlyCycle(taskId, read)
    if (mode === 'merge') startMerging(store, task, resolution.workflow)
    const targets = await mergeTargets(find(taskId), resolution)
    if (targets.length === 0) return finishMerge(taskId)
    const unsigned = targets.find((t) => t.expectedHead === '')
    if (unsigned) {
      return mergeSendBack(
        taskId,
        needsSignOff(
          unsigned,
          `Ted has no signed-off commit for ${unsigned.name}: its branch changed after the sign-off, or its pull request didn’t get the signed-off commit.`,
        ),
        undefined,
        true,
      )
    }
    const gh = options.gh
    if (!gh || !read) return 'wait'
    let remote: Map<string, RemotePullRequest>
    try {
      remote = remoteOf(taskId, targets, read)
    } catch (error) {
      if (needsSignIn(error)) {
        for (const target of targets) setWait(taskId, target.name, 'sign-in')
      }
      throw error
    }
    const ready: { target: MergeWork; pr: RemotePullRequest; noCi: boolean }[] = []
    const waitingForCi: { target: MergeWork; pr: RemotePullRequest }[] = []
    const anyway = mergeAnyway(task)
    const accepted = port.acceptedCi?.(taskId) ?? new Set<string>()
    const ci = { mergeAnyway: anyway, accepted }
    let open = 0
    for (const target of targets) {
      const pr = remote.get(target.name)
      if (!pr) {
        open++
        continue
      }
      const key = `${taskId}:${target.name}`
      const step = nextStep(target, pr, ci)
      if (step.kind !== 'merged') open++
      switch (step.kind) {
        case 'merged': {
          rebaseAsked.delete(key)
          const method = find(taskId).repos.find((r) => r.name === target.name)?.pullRequest
            ?.autoMerge
          store.pullRequestMerged(taskId, target.name, {
            ...(method !== undefined && { method }),
            noCi: false,
            byTed: false,
          })
          await removeMergedBranch(gh, target, pr)
          break
        }
        case 'closed':
          setWait(taskId, target.name, 'merge')
          break
        case 'changed': {
          const asked = rebaseAsked.get(key)
          if (asked?.from === target.expectedHead && asked.to === step.head) {
            return adoptRebase(task, target, step.head)
          }
          return mergeSendBack(
            taskId,
            needsSignOff(
              target,
              `The pull request’s branch changed on GitHub after sign-off: it’s at ${step.head}.`,
            ),
            undefined,
            true,
          )
        }
        case 'ready':
          return mergeSendBack(
            taskId,
            needsSignOff(target, `${target.repo}#${target.number} is still a draft.`),
            undefined,
            true,
          )
        case 'conflict':
          return conflictSendBack(taskId, target)
        case 'behind':
          if (rebaseAsked.get(key)?.from !== target.expectedHead) {
            try {
              const to = await holding(find(taskId), async () => {
                await obligations(taskId)
                return rebasePullRequest(gh, pr)
              })
              if (to !== undefined) rebaseAsked.set(key, { from: target.expectedHead, to })
            } catch (error) {
              if (/conflict/i.test(textOf(error))) {
                return conflictSendBack(taskId, target)
              }
              throw error
            }
          }
          setWait(taskId, target.name, 'ci')
          break
        case 'ci-failed':
          // Without an attempt identity for every check, a decision can’t be tied to one
          // attempt, so the failure is sent back as before.
          if (!port.ciFailures || [...remote.values()].some(unscoped)) {
            return mergeSendBack(
              taskId,
              `CI failed on ${target.repo}#${target.number} at Merge: ${checkList(
                pr,
                failingChecks(pr, ci),
              )}. Fix it, and the Task comes back through Validate for a short re-sign-off.`,
            )
          }
          setWait(taskId, target.name, 'ci')
          return 'wait'
        case 'wait':
          if (
            mode === 'gate' &&
            step.on === 'review' &&
            ciState(target, pr, ci) === 'passed' &&
            pr.mergeable === 'MERGEABLE'
          ) {
            ready.push({ target, pr, noCi: !target.hasCi })
            break
          }
          setWait(taskId, target.name, step.on)
          if (step.on === 'required-check') await ciBlocked(taskId, target, acceptedFailing(pr, ci))
          if (ciState(target, pr, ci) === 'pending') {
            waitingForCi.push({ target, pr })
          }
          if (step.autoMerge && mode === 'merge' && targets.length === 1)
            await enableAutoMerge(gh, task, target, pr)
          break
        case 'merge':
          ready.push({ target, pr, noCi: step.noCi })
          break
      }
    }
    await watchCi(task, waitingForCi)
    if (ready.length === 0 || ready.length !== open) {
      return open === 0 ? finishMerge(taskId) : 'wait'
    }
    if (mode === 'lead') return 'wait'
    if (mode === 'gate') {
      for (const { target } of ready) setWait(taskId, target.name, undefined)
      const kept = resolution.workflow.overnightKept
      if (kept) recordKept(store, taskId, 'merge', kept.reason, visitStart(store, find(taskId)))
      await holding(find(taskId), () => postMergeGate(find(taskId), ready))
      return 'wait'
    }
    for (const { target, pr, noCi } of ready) {
      await options.beforeMerge?.(taskId)
      const fresh = await port.resolve(find(taskId))
      const now = mergeMode(store, find(taskId), fresh.workflow)
      if (now !== 'merge') return 'busy'
      const method = chooseMethod(target.method, pr.allowed)
      if (!method) {
        console.error(`GitHub allows no merge method on ${target.repo}`)
        setWait(taskId, target.name, 'merge')
        return 'wait'
      }
      try {
        await holding(find(taskId), async () => {
          await obligations(taskId)
          await mergePullRequest(gh, target, method, { auto: false })
        })
      } catch (error) {
        if (error instanceof RequestError && error.status === 409) throw error
        if (needsSignIn(error)) {
          setWait(taskId, target.name, 'sign-in')
          throw error
        }
        const reread = await readNow()
        const now = reread
          ? (() => {
              try {
                return remoteOf(taskId, [target], reread).get(target.name)
              } catch {
                return undefined
              }
            })()
          : undefined
        if (now?.state !== 'MERGED') {
          if (!mergeSplit(find(taskId))) throw error
          return mergeSendBack(
            taskId,
            `Ted couldn’t merge ${target.repo}#${target.number}: ${redactSecrets(textOf(error))}`,
          )
        }
      }
      store.pullRequestMerged(taskId, target.name, {
        method,
        requested: target.method,
        noCi,
        byTed: true,
      })
      await removeMergedBranch(gh, target, pr)
    }
    return finishMerge(taskId)
  }

  function cycle(
    taskId: string,
    read: PullRequestRead | undefined,
    { onlyMergedOutside = false }: { onlyMergedOutside?: boolean } = {},
  ): Promise<MergeCycle> {
    if (cycles.has(taskId)) return Promise.resolve('busy')
    const running = Promise.resolve()
      .then(() => mergeCycle(taskId, read, onlyMergedOutside))
      .then(
        (next) => {
          if (next === 'done') held.delete(taskId)
          clearSignIn(taskId, read)
          return next
        },
        (error: unknown) => {
          if (!needsSignIn(error)) clearSignIn(taskId, read)
          throw error
        },
      )
    cycles.set(taskId, running)
    return running.finally(() => cycles.delete(taskId))
  }

  return {
    cycle,
    watch: watchMerge,
    watched,
    wake(taskId: string, { urgent: now }: { urgent: boolean }): void {
      if (now) urgent.add(taskId)
      waits.get(taskId)?.abort()
      if (tasks.is(taskId, 'merging')) watch?.kick()
    },
    forget(taskId: string): void {
      urgent.delete(taskId)
    },
    close(): void {
      closed = true
    },
    sendBack: mergeSendBack,
    targets: mergeTargets,
    inFlight: (id: string) => cycles.has(id),
    inFlightCount: () => cycles.size,
    settled: (id: string) =>
      cycles.get(id)?.then(
        () => undefined,
        () => undefined,
      ) ?? Promise.resolve(),
    disableAutoMerge: turnOffAutoMerge,
  }
}

export function mergeSplit(task: StoredTask): { merged: string[]; open: string[] } | undefined {
  const opened = task.repos.filter((r) => !r.removed && r.pullRequest !== undefined)
  const merged = opened.filter((r) => r.pullRequest?.state === 'merged').map((r) => r.name)
  const open = opened.filter((r) => r.pullRequest?.state !== 'merged').map((r) => r.name)
  return merged.length > 0 && open.length > 0 ? { merged, open } : undefined
}

export function commitTitlesOn(workflow: ResolvedWorkflow): boolean {
  return workflow.settings.stages.merge?.commit_titles !== false
}

const partwayFindings = ({ merged, open }: { merged: string[]; open: string[] }) =>
  `The merge stopped partway: ${joinAnd(merged)} already merged and Ted doesn’t revert it. Fix only ${joinAnd(open)}; don’t change ${joinAnd(merged)}. The Task comes back through Validate for a short re-sign-off, then Ted merges the rest.`

const needsSignIn = (error: unknown) =>
  error instanceof GhError && (error.kind === 'auth' || error.kind === 'missing')
const textOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const latest = (a: string, b: string) => (a > b ? a : b)

export function isCiStuck(comment: Comment): boolean {
  return comment.purpose?.kind === 'ci-stuck'
}

function conflictFindings(target: { repo: string; number: number; base: string }): string {
  return `${target.repo}#${target.number} conflicts with ${target.base}, so Ted couldn’t rebase it. Rebase onto origin/${target.base} and resolve the conflicts; the Task then comes back through Validate for a short re-sign-off.`
}

export const sendToLeadChoice = 'Send to Task Lead'

export const keepWaitingChoice = 'Keep waiting'

export const mergeAnywayChoice = 'Merge anyway'

export function noCiAgainChoice(repoName: string): string {
  return `Merge, and don’t wait for CI on ${repoName} again`
}

export function noCiAgainRepo<R extends { name: string }>(
  repos: readonly R[],
  choice: string | undefined,
): R | undefined {
  return repos.find((r) => noCiAgainChoice(r.name) === choice)
}

function mergesWithoutCi(choice: string | undefined): boolean {
  return (
    choice === mergeAnywayChoice ||
    (choice !== undefined && /^Merge, and don’t wait for CI on .+ again$/.test(choice))
  )
}

export function mergeMode(
  store: TedStore,
  task: Task,
  workflow: ResolvedWorkflow,
): MergeMode | undefined {
  if (!mergesHere(task.stage) || task.archived) return undefined
  if (!workflow.stages.some(mergesHere)) return 'off'
  const since = visitStart(store, task)
  if (
    store.mergeHistory(task.id).canceledAt !== undefined ||
    store
      .listComments(task.id)
      .some(
        (c) =>
          c.gate &&
          mergesHere(c.stage ?? '') &&
          c.answer?.kind === 'changes-requested' &&
          c.answer.at >= since,
      )
  )
    return 'canceled'
  if (leadPending(store, task.id)) return 'lead'
  const kept = workflow.overnightKept
  if (kept?.unseen) return 'gate'
  if (
    !(
      workflow.settings.stages.merge?.gate === true ||
      (workflow.overnightGates?.some(mergesHere) === true && mergeGateRequested(store, task))
    )
  )
    return 'merge'
  if (kept === undefined && skippedSince(store, task.id, task.stage, since)) return 'merge'
  const approved = store
    .listComments(task.id)
    .some(
      (c) =>
        c.gate &&
        mergesHere(c.stage ?? '') &&
        c.answer?.kind === 'approved' &&
        c.createdAt >= since,
    )
  return approved ? 'merge' : 'gate'
}

export function startMerging(store: TedStore, task: Task, workflow: ResolvedWorkflow): void {
  if (store.mergeHistory(task.id).started) return
  if (workflow.overnightGates?.some(mergesHere) && !mergeGateRequested(store, task)) {
    recordSkipped(store, task.id, 'merge')
  }
  store.mergeStarted(task.id)
}

export function leadPending(store: TedStore, taskId: string): boolean {
  const { awaitsLead, leadAdvanced } = store.mergeHistory(taskId)
  if (!awaitsLead) return false
  if (leadAdvanced === undefined) return true
  if (leadAdvanced.by === 'human') return false
  return openMergeFailures(store, taskId).some((f) => f.createdAt > leadAdvanced.at)
}

const closedResolutions = ['accepted', 'fixed', 'no-longer-applicable']

export function openMergeFailures(store: TedStore, taskId: string) {
  const since = store.listStageEntries(taskId).findLast((e) => mergesHere(e.stage))?.at ?? ''
  return store.failures
    .list(taskId)
    .filter(
      (f) =>
        (f.source.kind === 'github-ci' || f.source.kind === 'post-rebase-check') &&
        f.createdAt >= since &&
        !f.verifications?.length &&
        !closedResolutions.includes(f.resolutions.at(-1)?.resolution ?? ''),
    )
}

function mergeGateRequested(store: TedStore, task: Task): boolean {
  const since = visitStart(store, task)
  return store
    .listComments(task.id)
    .some((c) => c.gate && c.stage === task.stage && c.createdAt >= since)
}

function joinAnd(items: readonly string[]): string {
  if (items.length < 2) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}
