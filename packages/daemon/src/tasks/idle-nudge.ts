import type { Comment, Run } from '@ted/protocol'
import type { Clock, Timer } from '../clock.ts'
import type { StoredTask, TedStore } from '../store/index.ts'

export const nudgeMessage =
  'Continue. If you need the human to decide or do something, ask with `ted outcome ask "<question>"`; a plain `ted comment` doesn’t wait for them. If you can’t go on, end your reply with one line that starts `Stuck because:` and says why; Ted shows that line to the human.'

const idleTitle = 'The Task Lead is stuck'
const nudgeAgainChoice = 'Nudge again'
const restartFromBriefChoice = 'Restart from the brief'
const nudgeSteps = [1, 5, 15]
const stuckLine = /^[\s>*_-]*stuck because:[\s*_]*(.*?)[\s*_]*$/i

export type LeadOwed = 'nothing' | 'ted-working' | 'owed'

export interface IdleNudgeOptions {
  store: Pick<
    TedStore,
    | 'getRun'
    | 'getTask'
    | 'getComment'
    | 'listComments'
    | 'listStageEntries'
    | 'nudgesSince'
    | 'leadNudged'
    | 'postComment'
    | 'answerComment'
  >
  clock: Clock
  nudgeAfterMs: number
  owed(task: StoredTask, lead: Run): LeadOwed
  send(runId: string, text: string): Promise<void>
  lastSaid(run: Run): string | undefined
  liveLead(task: StoredTask): Run | undefined
  find(taskId: string): StoredTask
  restartFromBrief(
    task: StoredTask,
    asked: Comment,
    answer: () => void,
    askAgain: () => void,
  ): Promise<void>
  closed(): boolean
  inBackground(what: string, work: () => Promise<void>): void
}

export type IdleNudge = ReturnType<typeof createIdleNudge>

export function createIdleNudge(options: IdleNudgeOptions) {
  const {
    store,
    clock,
    nudgeAfterMs,
    owed,
    send,
    lastSaid,
    liveLead,
    find,
    restartFromBrief,
    closed,
    inBackground,
  } = options
  const timers = new Map<string, Timer>()

  function runChanged(run: Run): void {
    const timer = timers.get(run.id)
    if (run.state !== 'idle') {
      timer?.cancel()
      timers.delete(run.id)
      if (run.state === 'working' && run.taskId !== undefined) {
        if (store.getTask(run.taskId)?.leadRunId === run.id) {
          close(run.taskId, 'The Task Lead carried on.')
        }
      }
      return
    }
    if (timer || run.taskId === undefined) return
    const task = store.getTask(run.taskId)
    const nudged = task ? nudgesSinceHeard(task, run.id) : 0
    const next = clock.timeout(
      () => {
        timers.delete(run.id)
        if (!closed()) inBackground('nudge the Task Lead', () => nudgeIfIdle(run.id))
      },
      nudgeAfterMs * (nudgeSteps[nudged] ?? 1),
    )
    next.unref()
    timers.set(run.id, next)
  }

  function accepted(run: Run): void {
    timers.get(run.id)?.cancel()
    timers.delete(run.id)
    setImmediate(() => {
      if (closed()) return
      const now = store.getRun(run.id)
      if (now) runChanged(now)
    })
  }

  async function nudgeIfIdle(runId: string): Promise<void> {
    const run = store.getRun(runId)
    if (run?.state !== 'idle' || run.problem !== undefined || run.taskId === undefined) return
    const task = store.getTask(run.taskId)
    if (!task || task.leadRunId !== run.id || task.archived || task.stopped) return
    if (task.stage === 'backlog' || task.stage === 'done') return
    const verdict = owed(task, run)
    if (verdict === 'ted-working') {
      runChanged(run)
      return
    }
    if (verdict === 'owed') return
    if (nudgesSinceHeard(task, run.id) < nudgeSteps.length) await nudge(task, run)
    else askAboutIdle(task, run)
  }

  function nudgesSinceHeard(task: StoredTask, runId: string): number {
    const comments = store.listComments(task.id)
    const heard = [
      ...store.listStageEntries(task.id).map((e) => e.at),
      ...comments.flatMap((c) => (c.author.kind === 'human' ? [c.createdAt] : [])),
      ...comments.flatMap((c) => (c.answer === undefined ? [] : [c.answer.at])),
    ].reduce((a, b) => (a > b ? a : b), '')
    return store.nudgesSince(task.id, runId, heard)
  }

  async function nudge(task: StoredTask, run: Run): Promise<void> {
    store.leadNudged(task.id, run.id)
    await send(run.id, nudgeMessage)
  }

  function askAboutIdle(task: StoredTask, run: Run): void {
    const said = lastSaid(run)
    const reason = said === undefined ? undefined : stuckReason(said)
    const stopped = `It stopped again after ${nudgeSteps.length} nudges without asking you anything`
    ask(
      task.id,
      reason !== undefined
        ? `${reason}\n\n${stopped}.`
        : said === undefined
          ? `${stopped}, and it wrote no message.`
          : `${stopped} or saying why. Its last message:\n\n> ${oneLine(said, 500)}`,
    )
  }

  function ask(taskId: string, body: string): void {
    store.postComment({
      taskId,
      kind: 'question',
      author: { kind: 'ted' },
      title: idleTitle,
      purpose: { kind: 'idle-run' },
      body,
      choices: [nudgeAgainChoice, restartFromBriefChoice],
    })
  }

  function close(taskId: string, text: string): void {
    for (const question of store.listComments(taskId).filter(isIdleQuestion)) {
      store.answerComment(question.id, { kind: 'answered', at: new Date().toISOString(), text })
    }
  }

  function answer(
    task: StoredTask,
    comment: Comment,
    choice: string | undefined,
    record: (choice: string) => Comment,
  ): Promise<Comment> | undefined {
    if (comment.purpose?.kind !== 'idle-run') return undefined
    if (choice === nudgeAgainChoice) {
      return (async () => {
        const answered = record(choice)
        const run = liveLead(find(task.id))
        if (run) await nudge(task, run)
        return answered
      })()
    }
    if (choice === restartFromBriefChoice) {
      return (async () => {
        const answered: Comment[] = []
        await restartFromBrief(
          find(task.id),
          comment,
          () => {
            answered.push(record(choice))
          },
          () => ask(task.id, comment.body),
        )
        return answered[0] ?? store.getComment(comment.id) ?? comment
      })()
    }
    return undefined
  }

  function stop(): void {
    for (const timer of timers.values()) timer.cancel()
    timers.clear()
  }

  return { runChanged, accepted, answer, close, stop }
}

function stuckReason(text: string): string | undefined {
  const reason = text
    .split('\n')
    .map((line) => stuckLine.exec(line)?.[1] ?? '')
    .findLast((found) => found !== '')
  return reason === undefined ? undefined : oneLine(reason, 300)
}

function isIdleQuestion(comment: Comment): boolean {
  return (
    comment.kind !== 'note' && comment.purpose?.kind === 'idle-run' && comment.answer === undefined
  )
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
