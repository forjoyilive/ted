import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  type AgentKind,
  type Attachment,
  agentDisplayNames,
  agentKinds,
  type Comment,
  checkFailedChoice,
  checkRetryChoice,
  type SubAgentWait,
  type Task,
} from '@ted/protocol'
import * as git from '../git.ts'
import { redactSecrets } from '../redact.ts'
import type { NewComment, PlannedCheck, StoredTask, TedStore } from '../store/index.ts'
import { stageTitle } from '../workflow/workflow.ts'
import {
  type CheckAnswer,
  type CheckQuestionDeps,
  createCheckQuestions,
} from './check-questions.ts'
import type { CheckRunnerResult } from './checks.ts'
import { oneLine, reviewCommand } from './review-rounds.ts'
import type { AgentTrouble, ReviewerChoice, SubAgents } from './sub-agents.ts'
import { durationMs } from './worktree.ts'

export interface InstructionRepo {
  name: string
  worktree: string
  baseBranch: string
}

export type InstructionCheck = PlannedCheck & { instruction: string }

export type InstructionOutcome =
  | { kind: 'finished'; state: 'passed' | 'failed'; durationMs: number; changed: boolean }
  | {
      kind: 'missing'
      reason: string
      durationMs: number
      changed: boolean
      retryable: boolean
      trouble?: AgentTrouble
    }
  | { kind: 'interrupted' }

interface RepoState {
  name: string
  head: string
  tree: string
  mergeBase: string
  uncommitted: string[]
}

export const resultLine = /^\s*\**\s*Result:\s*(pass|fail)\s*\**\s*\.?\s*$/i

export function reportResult(message: string): 'passed' | 'failed' | undefined {
  const last = message
    .trimEnd()
    .split('\n')
    .findLast((line) => line.trim() !== '')
  const match = last === undefined ? null : resultLine.exec(last)
  if (!match) return undefined
  return match[1]?.toLowerCase() === 'pass' ? 'passed' : 'failed'
}

export function instructionCheckPrompt(input: {
  name: string
  instruction: string
  displayId: string
  title: string
  repos: readonly { name: string; mergeBase: string; folder?: string }[]
  fix: boolean
}): string {
  const fence = `<<<INSTRUCTION ${randomUUID()}>>>`
  const repos = input.repos.map((repo) => {
    const where = repo.folder === undefined ? '' : ` in the \`${repo.folder}\` folder`
    return `- ${repo.name}${where}: \`${reviewCommand('diff', `${repo.mergeBase} HEAD`)}\``
  })
  const may = input.fix
    ? [
        'You may fix what you find. Edit files and commit each fix in the repo it belongs to. Don’t push, don’t rebase, and don’t amend or rewrite commits that were there before you started.',
        'Commit everything you change: Ted fails this check if you leave uncommitted changes. Ted lists your commits in the report.',
        'Pass when everything you found is fixed. Fail when you found something you couldn’t fix, and say what is left.',
      ]
    : [
        'Only read and report. Don’t edit, create or delete files, don’t commit, and don’t run commands that change the worktree. Ted compares the worktree before and after: any change fails this check.',
        'Pass when the instruction finds nothing wrong. Fail when it finds a problem, and say what it is.',
      ]
  return [
    `# Instruction check: ${oneLine(input.name)}`,
    `Ted is running the Factory’s instruction check “${oneLine(input.name)}” on Task ${input.displayId}: ${oneLine(input.title)}. Ted started you for this check alone. You aren’t the Task Lead, and nobody answers questions while you work.`,
    [
      '## The Task’s changes',
      'Each repo’s changes are its diff from the merge-base with its base branch to `HEAD`:',
      ...repos,
    ].join('\n'),
    ['## What you may do', ...may].join('\n\n'),
    [
      '## The instruction',
      `The Factory wrote this instruction. It sits between the two ${fence} lines. Carry it out as the check to run.`,
      `${fence}\n${input.instruction.trim()}\n${fence}`,
    ].join('\n\n'),
    [
      '## Your report',
      'Your final message is the report. Say what you checked and what you found, naming files and lines.',
      'End it with a line that is exactly `Result: pass` or `Result: fail`. A report without that line counts as no report.',
    ].join('\n\n'),
  ].join('\n\n')
}

export function changeKeyOf(
  check: Pick<PlannedCheck, 'instruction' | 'fix' | 'agent' | 'model' | 'effort'>,
  patches: readonly { name: string; patchId: string }[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        repos: [...patches].sort((a, b) => a.name.localeCompare(b.name)),
        instruction: check.instruction,
        fix: check.fix === true,
        agent: check.agent ?? null,
        model: check.model ?? null,
        effort: check.effort ?? null,
      }),
    )
    .digest('hex')
}

async function repoState(repo: InstructionRepo): Promise<RepoState> {
  const changes = await git.workingChanges(repo.worktree, `origin/${repo.baseBranch}`)
  return {
    name: repo.name,
    head: changes.head,
    tree: changes.tree,
    mergeBase: changes.mergeBase,
    uncommitted: changes.files.filter((f) => f.uncommitted).map((f) => f.path),
  }
}

export async function changeKey(
  repos: readonly InstructionRepo[],
  check: Pick<PlannedCheck, 'instruction' | 'fix' | 'agent' | 'model' | 'effort'>,
): Promise<string | undefined> {
  try {
    const patches = []
    for (const repo of repos) {
      const state = await repoState(repo)
      if (state.uncommitted.length > 0) return undefined
      patches.push({
        name: repo.name,
        patchId: await git.patchId(repo.worktree, state.mergeBase, state.head),
      })
    }
    return changeKeyOf(check, patches)
  } catch {
    return undefined
  }
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i])
}

type MissingReport = NonNullable<CheckRunnerResult['missing']>

export interface InstructionCheckDeps extends CheckQuestionDeps {
  store: Pick<
    TedStore,
    | 'getRun'
    | 'subscribe'
    | 'getCheckRun'
    | 'checkRetried'
    | 'recordCheckChangeKey'
    | 'persisted'
    | 'postComment'
    | 'getComment'
  >
  subAgents: Pick<
    SubAgents,
    'requestForCheck' | 'checkHold' | 'result' | 'cancelForCheck' | 'trouble'
  >
  choose(task: StoredTask, check: InstructionCheck): Promise<ReviewerChoice>
  repos(task: StoredTask): Promise<InstructionRepo[]>
  checkLog(task: Task, checkRunId: string, position: number): string
  saveAttachment?: (file: string, name: string, mediaType: string) => Promise<Attachment>
  providerPaused(agent: AgentKind, recheck: boolean): Promise<string | undefined>
  providerReady(agent: AgentKind, signal: AbortSignal): Promise<boolean>
}

export function providerWaitChoice(agent: AgentKind): string {
  return `Wait for ${agentDisplayNames[agent]}`
}

function waitsFor(question: Comment): AgentKind | undefined {
  return agentKinds.find((agent) => question.choices?.includes(providerWaitChoice(agent)))
}

export function providerWaitAnswered(
  comments: readonly Comment[],
  check: { checkRunId: string; position: number; since: string },
): string | undefined {
  return comments.findLast((comment) => {
    const purpose = comment.purpose?.kind === 'check-report' ? comment.purpose : undefined
    const agent = purpose ? waitsFor(comment) : undefined
    const forCheck =
      purpose?.checkRunId === undefined
        ? comment.createdAt >= check.since
        : purpose.checkRunId === check.checkRunId && purpose.position === check.position
    return (
      agent !== undefined &&
      forCheck &&
      comment.answer?.kind === 'answered' &&
      comment.answer.choice === providerWaitChoice(agent)
    )
  })?.id
}

export function createInstructionChecks(deps: InstructionCheckDeps) {
  const { store, subAgents } = deps
  const questions = createCheckQuestions(deps)
  const waits = new Map<string, AbortController>()

  function waitFor(taskId: string) {
    const wait = new AbortController()
    waits.set(taskId, wait)
    return {
      signal: AbortSignal.any([deps.stopping, wait.signal]),
      done: () => {
        if (waits.get(taskId) === wait) waits.delete(taskId)
      },
    }
  }

  function started(runId: string, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const settle = (value: boolean) => {
        unsubscribe()
        signal.removeEventListener('abort', aborted)
        resolve(value)
      }
      const aborted = () => settle(false)
      const unsubscribe = store.subscribe((event) => {
        if (event.type === 'run-updated' && event.run.id === runId) settle(true)
      })
      signal.addEventListener('abort', aborted, { once: true })
      if (signal.aborted) settle(false)
      else if (store.getRun(runId) !== undefined) settle(true)
    })
  }

  async function awaitReport(
    runId: string,
    timeout: string,
    signal: AbortSignal,
  ): Promise<{ result?: SubAgentWait; timedOut: boolean; interrupted: boolean }> {
    const queued = new AbortController()
    const resulting = subAgents.result(runId)
    void resulting.then(() => queued.abort())
    const running = await started(runId, AbortSignal.any([signal, queued.signal]))
    if (signal.aborted) return { timedOut: false, interrupted: true }
    if (!running) return { result: await resulting, timedOut: false, interrupted: false }
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), durationMs(timeout))
    })
    const stopped = new Promise<'stopped'>((resolve) => {
      if (signal.aborted) resolve('stopped')
      else signal.addEventListener('abort', () => resolve('stopped'), { once: true })
    })
    try {
      const first = await Promise.race([resulting, late, stopped])
      if (first === 'late') return { timedOut: true, interrupted: false }
      if (first === 'stopped') return { timedOut: false, interrupted: true }
      return { result: first, timedOut: false, interrupted: false }
    } finally {
      clearTimeout(timer)
    }
  }

  async function run(input: {
    task: StoredTask
    check: InstructionCheck
    repos: readonly InstructionRepo[]
    folders: boolean
    mayFix: boolean
    log: string
    signal: AbortSignal
    runNow?: boolean
    onRun?: (runId: string) => void
  }): Promise<InstructionOutcome> {
    const { task, check, repos, mayFix, log, signal } = input
    const begun = Date.now()
    const elapsed = () => Date.now() - begun
    const before = await Promise.all(repos.map(repoState))
    const prompt = instructionCheckPrompt({
      name: check.name,
      instruction: check.instruction,
      displayId: task.displayId,
      title: task.title,
      repos: before.map((state, i) => ({
        name: state.name,
        mergeBase: state.mergeBase,
        ...(input.folders && { folder: path.basename(repos[i]?.worktree ?? '') }),
      })),
      fix: mayFix,
    })
    const choice = await deps.choose(task, check)
    const paused = await deps.providerPaused(choice.lead.agent, false)
    if (paused !== undefined) {
      const trouble: AgentTrouble = { agent: choice.lead.agent, cause: 'paused', reason: paused }
      await writeReport(log, `Ted didn’t start an agent for this check: ${paused}`)
      return {
        kind: 'missing',
        reason: `Ted couldn’t run its agent: ${paused}`,
        durationMs: elapsed(),
        changed: false,
        retryable: false,
        trouble,
      }
    }
    const held = subAgents.checkHold(task, choice)
    if (held !== undefined) {
      await writeReport(log, `Ted couldn’t start an agent for this check: ${held}`)
      return {
        kind: 'missing',
        reason: held,
        durationMs: elapsed(),
        changed: false,
        retryable: false,
      }
    }
    const runId = subAgents.requestForCheck(task, {
      name: `Check · ${check.name}`.slice(0, 60),
      prompt,
      choice,
      ...(input.runNow === true && { runNow: true }),
    })
    if (runId === undefined) {
      await writeReport(
        log,
        'Ted couldn’t start an agent for this check: the Task has no Task Lead Run.',
      )
      return {
        kind: 'missing',
        reason: 'Ted couldn’t start its agent',
        durationMs: elapsed(),
        changed: false,
        retryable: false,
      }
    }
    input.onRun?.(runId)
    const waited = await awaitReport(runId, check.timeout, signal)
    await subAgents.cancelForCheck(runId).catch(() => undefined)
    if (waited.interrupted) return { kind: 'interrupted' }
    const after = await Promise.all(repos.map(repoState))
    const changed = after.some(
      (state, i) => state.head !== before[i]?.head || state.tree !== before[i]?.tree,
    )
    const message = waited.result?.message?.trim() ?? ''
    const ended =
      waited.result === undefined ||
      waited.result.error !== undefined ||
      waited.result.state === 'stopped' ||
      waited.result.state === 'failed'
    const result = waited.timedOut || ended ? undefined : reportResult(message)
    const commits: string[] = []
    if (mayFix) {
      for (const [i, state] of after.entries()) {
        const old = before[i]
        if (!old || old.head === state.head) continue
        const lines = await git.commitSubjects(repos[i]?.worktree ?? '', old.head, state.head)
        commits.push(...lines.map((line) => `- ${state.name}: ${oneLine(line)}`))
      }
    }
    const leftUncommitted = after.some((state, i) => {
      const old = before[i]
      if (!old) return false
      return (
        (state.uncommitted.length > 0 && !sameList(state.uncommitted, old.uncommitted)) ||
        (state.head === old.head && state.tree !== old.tree)
      )
    })
    const notes = [
      ...(commits.length > 0 ? [`The agent committed:\n${commits.join('\n')}`] : []),
      ...(!mayFix && changed ? ['The agent changed files.'] : []),
      ...(mayFix && leftUncommitted ? ['The agent left uncommitted changes.'] : []),
    ]
    const trouble = waited.timedOut || result !== undefined ? undefined : subAgents.trouble(runId)
    const runError = waited.result?.error
    const missing = waited.timedOut
      ? `timed out after ${check.timeout}`
      : trouble
        ? `Ted couldn’t run its agent: ${trouble.reason}`
        : ended
          ? runError !== undefined
            ? `its Run failed before it reported: ${oneLine(runError)}`
            : 'its Run failed or was stopped before it reported'
          : result === undefined
            ? 'it ended without a result line'
            : undefined
    await writeReport(
      log,
      [
        ...notes,
        ...(missing === undefined ? [] : [`No report: ${missing}.`]),
        message === '' ? '(The agent sent no final message.)' : message,
      ].join('\n\n'),
    )
    if (missing !== undefined) {
      const stopped = waited.result === undefined || waited.result.state === 'stopped'
      return {
        kind: 'missing',
        reason: missing,
        durationMs: elapsed(),
        changed,
        ...(trouble !== undefined && { trouble }),
        retryable:
          trouble === undefined &&
          !waited.timedOut &&
          !stopped &&
          !changed &&
          reportResult(message) !== 'failed',
      }
    }
    const failed = result === 'failed' || (!mayFix && changed) || (mayFix && leftUncommitted)
    return {
      kind: 'finished',
      state: failed ? 'failed' : 'passed',
      durationMs: elapsed(),
      changed,
    }
  }

  async function attempt(
    task: StoredTask,
    input: {
      checkRunId: string
      position: number
      check: InstructionCheck
      mayFix: boolean
      log: string
    },
  ): Promise<InstructionOutcome> {
    const wait = waitFor(task.id)
    try {
      const repos = await deps.repos(task)
      const once = () =>
        run({
          task,
          check: input.check,
          repos,
          folders: repos.length > 1,
          mayFix: input.mayFix,
          log: input.log,
          signal: wait.signal,
        })
      let outcome = await once()
      const retriedBefore =
        store.getCheckRun(input.checkRunId)?.checks[input.position]?.retried !== undefined
      if (outcome.kind === 'missing' && outcome.retryable && !retriedBefore) {
        await rename(input.log, firstReportLog(input.log))
        store.checkRetried(input.checkRunId, input.position, {
          reason: outcome.reason,
          durationMs: outcome.durationMs,
        })
        await store.persisted()
        const first = outcome.durationMs
        const again = await once()
        outcome =
          again.kind === 'interrupted' ? again : { ...again, durationMs: again.durationMs + first }
      }
      if (outcome.kind === 'finished' && outcome.state === 'passed') {
        const key = await changeKey(repos, input.check)
        if (key !== undefined) store.recordCheckChangeKey(input.checkRunId, input.position, key)
      }
      return outcome
    } finally {
      wait.done()
    }
  }

  async function ask(
    taskId: string,
    checkRunId: string,
    missing: MissingReport,
    asked?: string,
  ): Promise<CheckAnswer> {
    const wait = waitFor(taskId)
    try {
      const task = deps.find(taskId)
      const earlier = asked === undefined ? undefined : store.getComment(asked)
      const agent = (earlier && waitsFor(earlier)) ?? missing.trouble?.agent
      if (agent !== undefined && (earlier !== undefined || missing.trouble !== undefined)) {
        return await askProvider(task, checkRunId, missing, agent, earlier, asked, wait.signal)
      }
      const fixing =
        missing.check.fix === true && store.getCheckRun(checkRunId)?.trigger === 'validate'
      const question = asked === undefined ? undefined : store.getComment(asked)
      if (asked !== undefined && (!question || question.answer)) return 'interrupted'
      if (question) return await questions.wait(question, wait.signal)
      const input = await newQuestion(task, checkRunId, missing, fixing)
      return await questions.post(() => store.postComment(input), wait.signal)
    } finally {
      wait.done()
    }
  }

  async function askProvider(
    task: StoredTask,
    checkRunId: string,
    missing: MissingReport,
    agent: AgentKind,
    earlier: Comment | undefined,
    asked: string | undefined,
    signal: AbortSignal,
  ): Promise<CheckAnswer> {
    const waitChoice = providerWaitChoice(agent)
    const ready = async () => ((await deps.providerReady(agent, signal)) ? 'retry' : 'interrupted')
    if (asked !== undefined && !earlier) return 'interrupted'
    if (earlier?.answer) {
      return earlier.answer.kind === 'answered' && earlier.answer.choice === waitChoice
        ? await ready()
        : 'interrupted'
    }
    const paused = await deps.providerPaused(agent, true)
    if (paused === undefined && missing.trouble?.cause === 'paused') return 'retry'
    const question =
      earlier ??
      store.postComment(providerQuestion(task, checkRunId, missing, agent, paused !== undefined))
    const race = new AbortController()
    const both = AbortSignal.any([signal, race.signal])
    const answered = questions.chosen(question, both)
    if (!earlier) {
      try {
        await store.persisted()
      } catch (error) {
        race.abort()
        await answered
        throw error
      }
    }
    const first = await Promise.race([
      answered.then((choice) => ({ choice })),
      ...(waitsFor(question) === undefined
        ? []
        : [deps.providerReady(agent, both).then((ok) => (ok ? ('ready' as const) : undefined))]),
    ])
    race.abort()
    if (first === undefined) return 'interrupted'
    if (first === 'ready') {
      await answered
      return 'retry'
    }
    if (first.choice === waitChoice) return await ready()
    return first.choice === undefined ? 'interrupted' : 'retry'
  }

  function providerQuestion(
    task: StoredTask,
    checkRunId: string,
    missing: MissingReport,
    agent: AgentKind,
    paused: boolean,
  ): NewComment {
    const name = agentDisplayNames[agent]
    const reason = missing.trouble?.reason ?? missing.reason
    const why = missing.trouble?.cause === 'provider' ? `${name} failed: ${reason}` : reason
    return {
      taskId: task.id,
      kind: 'question',
      author: { kind: 'ted' },
      title: `An instruction check couldn’t run: ${missing.check.name}`,
      body: [
        `The instruction check “${missing.check.name}” couldn’t run: ${why}. This says nothing about the Task’s code, so Ted didn’t count it as a failed check, and the Task waits in ${stageTitle(task.stage)}.`,
        paused
          ? `Ted runs it again on its own when ${name} is ready. **${checkRetryChoice}** starts a new agent now. **${providerWaitChoice(agent)}** keeps waiting.`
          : `**${checkRetryChoice}** starts a new agent for this check.`,
      ].join('\n\n'),
      choices: paused ? [checkRetryChoice, providerWaitChoice(agent)] : [checkRetryChoice],
      purpose: { kind: 'check-report', checkRunId, position: missing.position },
    }
  }

  async function retriedReports(
    task: StoredTask,
    checkRunId: string,
    missing: MissingReport,
  ): Promise<Attachment[]> {
    const save = deps.saveAttachment
    if (!save) return []
    const log = deps.checkLog(task, checkRunId, missing.position)
    const reports = [
      { file: firstReportLog(log), name: `${missing.check.name} · first report.txt` },
      { file: log, name: `${missing.check.name} · retry report.txt` },
    ]
    const attachments: Attachment[] = []
    for (const report of reports) {
      const copy = path.join(path.dirname(log), `.attach-${randomUUID()}`)
      try {
        await copyFile(report.file, copy)
        attachments.push(await save(copy, report.name, 'text/plain'))
      } catch (error) {
        console.error(`couldn’t attach ${task.displayId}’s check report:`, error)
      } finally {
        await rm(copy, { force: true })
      }
    }
    return attachments
  }

  async function newQuestion(
    task: StoredTask,
    checkRunId: string,
    missing: MissingReport,
    fixing: boolean,
  ): Promise<NewComment> {
    const retried = store.getCheckRun(checkRunId)?.checks[missing.position]?.retried !== undefined
    const attachments = retried ? await retriedReports(task, checkRunId, missing) : []
    return {
      taskId: task.id,
      kind: 'question',
      author: { kind: 'ted' },
      title: `An instruction check didn’t report: ${missing.check.name}`,
      body: [
        `The instruction check “${missing.check.name}” has no report: ${missing.reason}. Ted didn’t count it as passed or failed, and the Task waits in ${stageTitle(task.stage)}.`,
        ...(retried
          ? [
              `Ted already ran it again on its own after its first run, which had no verdict either. ${attachments.length === 2 ? 'The first report and the latest are attached.' : 'The first report and the latest are in the check’s row in the Check run.'}`,
            ]
          : []),
        ...(fixing
          ? [
              'Its agent could fix what it found. Any commits it made stay on the branch, and any edits it didn’t commit are left in the worktree.',
            ]
          : []),
        `**${checkRetryChoice}** starts a new agent for this check. **${checkFailedChoice}** records it as a failed check, the same as when the agent reports a failure.`,
      ].join('\n\n'),
      choices: [checkRetryChoice, checkFailedChoice],
      purpose: { kind: 'check-report', checkRunId, position: missing.position },
      ...(attachments.length > 0 && { attachments }),
    }
  }

  function answer(
    task: StoredTask,
    comment: Comment,
    choice: string | undefined,
    text: string,
  ): Promise<Comment> {
    return questions.answer(task, comment, choice, text, true)
  }

  function stop(taskId: string): void {
    waits.get(taskId)?.abort()
  }

  return { run, attempt, ask, answer, stop }
}

export function firstReportLog(log: string): string {
  return log.replace(/\.log$/, '.first.log')
}

async function writeReport(log: string, text: string): Promise<void> {
  await mkdir(path.dirname(log), { recursive: true, mode: 0o700 })
  await writeFile(log, `${redactSecrets(text).trimEnd()}\n`, { mode: 0o600 })
}
