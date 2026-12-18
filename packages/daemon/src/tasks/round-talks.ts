import type {
  Comment,
  CommentAnswer,
  Run,
  TalkThroughRequest,
  TalkThroughResult,
} from '@ted/protocol'
import type { Agents } from '../agents/index.ts'
import { type Clock, clockWait } from '../clock.ts'
import { RequestError } from '../errors.ts'
import type { RunManager } from '../runs/run-manager.ts'
import type { Steering, SteeringSource } from '../runs/steering.ts'
import type { StoredTask, TedStore } from '../store/index.ts'
import type { InFlight } from './in-flight.ts'
import { type createLeadLifecycle, liveLeadOf } from './lead-lifecycle.ts'
import type { Caller } from './tasks.ts'

interface RoundTalkDeps {
  store: TedStore
  runs: RunManager
  agents: Agents
  clock: Clock
  steering: Steering
  signal: AbortSignal
  closed(): boolean
  inFlight: InFlight
  leadLifecycle: Pick<
    ReturnType<typeof createLeadLifecycle>,
    'applying' | 'recovering' | 'pendingRevive'
  >
  stoppingByHand: ReadonlySet<string>
  continuing: ReadonlySet<string>
  find(ref: string): StoredTask
  taskLead(ref: string, caller: Caller, does: string): { task: StoredTask; runId: string }
  canStartFresh(task: StoredTask): boolean
  waitsForBlockers(taskId: string): boolean
  holding<T>(task: StoredTask, work: () => Promise<T>): Promise<T>
  answerRequest(task: StoredTask, comment: Comment, answer: CommentAnswer): Comment
  deliver(task: StoredTask, text: string): Promise<boolean>
  inBackground(what: string, work: () => Promise<void>): void
  pump(): Promise<void>
}

export function createRoundTalks(deps: RoundTalkDeps) {
  const {
    store,
    runs,
    agents,
    clock,
    steering,
    signal,
    inFlight,
    leadLifecycle,
    stoppingByHand,
    continuing,
    find,
    taskLead,
    canStartFresh,
    holding,
    answerRequest,
    deliver,
    inBackground,
    pump,
  } = deps
  const liveLead = (task: StoredTask) => liveLeadOf(store, task)

  function openTalkRound(commentId: string) {
    const round = store.getComment(commentId)
    if (!round) throw new RequestError(404, `no comment ${commentId}`)
    if (round.kind !== 'round')
      throw new RequestError(400, 'only a Clarify round can be talked through')
    if (round.answer) throw new RequestError(409, 'this round has already been answered')
    return { task: find(round.taskId), round }
  }

  function talkLead(task: StoredTask): Run {
    const run = liveLead(task)
    if (!run) {
      throw new RequestError(
        409,
        `${task.displayId}’s Task Lead isn’t running, so there’s no one to talk it through with`,
      )
    }
    return run
  }

  function talkMessages(runId: string, since: string, until: string): number {
    const run = store.getRun(runId)
    if (!run) return 0
    const within = (at: string | undefined) => at !== undefined && at >= since && at <= until
    const human = store
      .runMessages(runId)
      .filter((m) => m.from !== 'ted' && m.queued !== true && within(m.at))
    const agent = agents
      .get(run.agent)
      .chat(runs.output.entries(runId), run.cwd)
      .filter((entry) => entry.kind === 'agent' && within(entry.at))
    return human.length + agent.length
  }

  function availableTalkLead(task: StoredTask, admitted = false): Run | undefined {
    const run = liveLead(task)
    if (
      !run ||
      task.stopped ||
      task.archived ||
      task.stage === 'done' ||
      task.stage === 'backlog' ||
      run.problem ||
      store.agentPauses()[run.agent] ||
      (inFlight.is(task.id, 'held') && !admitted) ||
      leadLifecycle.applying(task.id) ||
      leadLifecycle.recovering(run.id) ||
      task.leadRestartPending
    )
      return undefined
    return run
  }

  function talkLine(round: Comment): string {
    return `The human wants to talk Round ${round.round?.number ?? ''} “${round.title ?? ''}” through with you here; when it’s settled, post a summary with \`ted ask --close --summary <file>\`.`
  }

  function bindRoundTalk(task: StoredTask, round: Comment): Comment {
    const run = talkLead(task)
    const bound =
      round.talk?.runId === run.id &&
      (!round.talkRequested ||
        store.pendingRoundTalks(run.id).some((pending) => pending.round.id === round.id))
    const talking = bound ? round : store.startRoundTalk(round.id, run.id, talkLine(round))
    inBackground('deliver the talk request', () => steering.changed(run.id))
    void pump()
    return talking
  }

  function pendingTalks(taskId: string, admitted = false): void {
    const task = store.getTask(taskId)
    if (!task || stoppingByHand.has(task.id) || !availableTalkLead(task, admitted)) return
    for (const round of store.listComments(taskId)) {
      if (round.kind === 'round' && !round.answer && round.talkRequested) bindRoundTalk(task, round)
    }
  }

  async function requestTalk(
    commentId: string,
    request: TalkThroughRequest,
  ): Promise<TalkThroughResult> {
    const { task, round } = openTalkRound(commentId)
    if (task.archived || task.stage === 'done' || task.stage === 'backlog') {
      throw new RequestError(409, 'this Task is no longer available for a talk')
    }
    if (stoppingByHand.has(task.id))
      throw new RequestError(409, 'the Task is still stopping; try again')
    const stoppedByTed = store.tedStopPending(task.id)
    if (
      (stoppedByTed || (task.stopped && store.taskStoppedByHuman(task.id))) &&
      !request.confirmResume
    )
      return { resumeRequired: true }
    if (availableTalkLead(task)) return bindRoundTalk(task, round)
    if (task.status?.kind === 'failed') {
      throw new RequestError(409, 'retry the failed Task before talking it through')
    }
    if (
      task.stopped ||
      (!liveLead(task) &&
        canStartFresh(task) &&
        !leadLifecycle.pendingRevive(task.id) &&
        !leadLifecycle.recovering(task.leadRunId ?? ''))
    ) {
      if (stoppedByTed) store.answerTedStop(task.id, 'restart')
      store.resumeTask(task.id, {
        waitForBlockers: deps.waitsForBlockers(task.id),
        talkCommentId: round.id,
      })
    } else if (!round.talkRequested) store.requestRoundTalk(round.id)
    await store.persisted()
    void pump()
    return store.getComment(round.id) ?? round
  }

  async function done(commentId: string): Promise<Comment> {
    const { task, round } = openTalkRound(commentId)
    if (!round.talk) throw new RequestError(409, 'this round isn’t being talked through')
    if (round.talk.doneAt !== undefined) return round
    if (talkLead(task).id !== round.talk.runId) {
      throw new RequestError(
        409,
        'The Task Lead has restarted since this talk began; click Talk it through to talk with the new one',
      )
    }
    const done = store.roundTalkDone(round.id)
    await deliver(
      task,
      [
        `The human is done talking Round ${round.round?.number ?? ''} through.`,
        'Write a summary of the talk to a file: each question and what you agreed, then what is still open. Post it with `ted ask --close --summary <file>`; Ted posts it as your note and closes the round as answered in Talk it through.',
        'If anything is still open, ask it in a new round with `ted ask --round <file>` after closing this one.',
      ].join('\n\n'),
    )
    return done
  }

  async function close(ref: string, caller: Caller, summary: string): Promise<Comment> {
    const { task, runId } = taskLead(ref, caller, 'closes a round')
    const text = summary.trim()
    if (text === '') throw new RequestError(400, 'the summary is empty')
    return holding(task, async () => {
      const round = store
        .listComments(task.id)
        .find((c) => c.kind === 'round' && c.answer === undefined && c.talk !== undefined)
      if (!round?.talk) {
        throw new RequestError(
          409,
          'no round is being talked through; `ted ask --close` closes a round after the human clicks Talk it through',
        )
      }
      if (round.talk.runId !== runId) {
        throw new RequestError(
          409,
          `the human talked Round ${round.round?.number ?? ''} through with an earlier Task Lead Run; ask them to click Talk it through again, or ask a new round`,
        )
      }
      const note = store.postComment({
        taskId: task.id,
        body: text,
        author: { kind: 'run', runId },
      })
      const at = new Date().toISOString()
      return answerRequest(task, round, {
        kind: 'answered',
        at,
        talkedThrough: {
          runId: round.talk.runId,
          summaryId: note.id,
          messages: talkMessages(round.talk.runId, round.talk.startedAt, note.createdAt),
        },
      })
    })
  }

  function wakeOnStartup() {
    for (const task of store.listTasks()) {
      if (store.listComments(task.id).some((c) => c.talkRequested)) pendingTalks(task.id)
    }
  }

  function needsContinuation(task: StoredTask) {
    return (
      !!availableTalkLead(task) &&
      store.listComments(task.id).some((comment) => comment.talkRequested && !comment.answer)
    )
  }

  function consumedPending(runId: string) {
    const pending = store.pendingRoundTalks(runId)
    if (!pending.length) return false
    const consumed = new Set(runs.consumedInputs(runId))
    return pending.some(({ messageId }) => consumed.has(messageId))
  }

  function retainedIds(task: StoredTask | undefined, runId: string) {
    return task && !task.stopped && !task.archived && task.leadRunId === runId
      ? store.pendingRoundTalks(runId).map(({ messageId }) => messageId)
      : []
  }

  function messagesFor(runId: string) {
    return store.pendingRoundTalks(runId).map(({ messageId, round }) => ({
      id: messageId,
      text: talkLine(round),
      at: round.talk?.startedAt ?? round.createdAt,
    }))
  }

  function delivered(runId: string, ids: readonly string[]) {
    for (const { messageId, round } of store.pendingRoundTalks(runId)) {
      if (ids.includes(messageId)) store.roundTalkNotified(round.id, runId, messageId)
    }
  }

  const source: SteeringSource = {
    acknowledged: true,
    revocable: true,
    signal,
    pending(run) {
      if (store.getRun(run.id)?.state !== 'working' || continuing.has(run.taskId ?? '')) return []
      const task = run.taskId === undefined ? undefined : store.getTask(run.taskId)
      if (!task || stoppingByHand.has(task.id) || availableTalkLead(task)?.id !== run.id) return []
      return messagesFor(run.id)
    },
    delivered(run, ids) {
      const task = run.taskId === undefined ? undefined : store.getTask(run.taskId)
      if (!task || availableTalkLead(task)?.id !== run.id) return
      delivered(run.id, ids)
    },
  }

  function continueTalks(taskId: string) {
    const run = liveLead(find(taskId))
    if (!run) return
    pendingTalks(taskId, true)
    const pending = messagesFor(run.id)
    if (pending.length) return dispatch(taskId, run.id, pending)
  }

  async function dispatch(taskId: string, runId: string, pending: ReturnType<typeof messagesFor>) {
    const ids = pending.map((message) => message.id)
    await store.persisted()
    let accepted = false
    while (!deps.closed() && !signal.aborted) {
      const current = store.getTask(taskId)
      const live = store.getRun(runId)
      if (
        !current ||
        current.stopped ||
        current.archived ||
        current.stage === 'done' ||
        current.stage === 'backlog' ||
        current.waitsForBlockers ||
        current.leadRunId !== runId ||
        !live ||
        live.state === 'finished' ||
        live.problem ||
        store.agentPauses()[live.agent] !== undefined ||
        !store.pendingRoundTalks(runId).some(({ messageId }) => ids.includes(messageId))
      )
        break
      if (store.newWorkHold() === undefined && availableTalkLead(current, true)?.id === runId) {
        accepted = await runs.dispatch(
          runId,
          pending.map(({ id, text }) => ({ id, text })),
          false,
          (id) => {
            const current = find(taskId)
            return (
              store.newWorkHold() === undefined &&
              !current.waitsForBlockers &&
              availableTalkLead(current, true)?.id === runId &&
              store
                .pendingRoundTalks(runId)
                .some(({ messageId }) => id === undefined || id === messageId)
            )
          },
          { revocable: true, signal },
        )
        if (accepted) break
      }
      await clockWait(clock, 150, signal)
    }
    if (accepted) {
      delivered(runId, ids)
      await store.persisted()
    }
  }

  return {
    request: requestTalk,
    done,
    close,
    wake: (taskId: string) => pendingTalks(taskId),
    wakeOnStartup,
    needsContinuation,
    consumedPending,
    retainedIds,
    source,
    continueTalks,
  }
}
