import type { Comment, Run } from '@ted/protocol'
import { beforeEach, expect, test } from 'vitest'
import type { StoredTask } from '../src/store/index.ts'
import {
  createIdleNudge,
  type IdleNudgeOptions,
  type LeadOwed,
  nudgeMessage,
} from '../src/tasks/idle-nudge.ts'
import { ManualClock } from './support/manual-clock.ts'

const base = 1000
const taskId = 'task-1'

let clock: ManualClock
let run: Run
let task: StoredTask
let comments: Comment[]
let nudges: { runId: string; at: string }[]
let sent: string[]
let owed: LeadOwed
let lastSaid: string | undefined
let background: Promise<void>[]

const store: IdleNudgeOptions['store'] = {
  getRun: (id) => (id === run.id ? run : undefined),
  getTask: (id) => (id === taskId ? task : undefined),
  getComment: (id) => comments.find((c) => c.id === id),
  listComments: () => comments,
  listStageEntries: () => [],
  nudgesSince: (_taskId, runId, since) =>
    nudges.filter((n) => n.runId === runId && n.at >= since).length,
  leadNudged: (_taskId, runId) => {
    nudges.push({ runId, at: new Date().toISOString() })
  },
  postComment: (input) => {
    const comment = {
      id: `c${comments.length + 1}`,
      taskId: input.taskId,
      kind: input.kind,
      author: input.author,
      title: input.title,
      purpose: input.purpose,
      body: input.body,
      choices: input.choices,
      createdAt: new Date().toISOString(),
    } as Comment
    comments.push(comment)
    return comment
  },
  answerComment: (id, answer) => {
    const comment = comments.find((c) => c.id === id) as Comment
    comment.answer = answer
    return comment
  },
}

function idleNudge() {
  return createIdleNudge({
    store,
    clock,
    nudgeAfterMs: base,
    owed: () => owed,
    send: async (_runId, text) => {
      sent.push(text)
    },
    lastSaid: () => lastSaid,
    liveLead: () => run,
    find: () => task,
    restartFromBrief: async () => {},
    closed: () => false,
    inBackground: (_what, work) => {
      background.push(work())
    },
  })
}

async function elapse(ms: number) {
  clock.advance(ms)
  await Promise.all(background)
  background = []
}

function goIdle(nudge: ReturnType<typeof idleNudge>) {
  run = { ...run, state: 'idle' }
  nudge.runChanged(run)
}

function carryOn(nudge: ReturnType<typeof idleNudge>) {
  run = { ...run, state: 'working' }
  nudge.runChanged(run)
}

beforeEach(() => {
  clock = new ManualClock(0)
  run = { id: 'lead', taskId, agent: 'claude', state: 'working' } as Run
  task = { id: taskId, leadRunId: 'lead', stage: 'work' } as StoredTask
  comments = []
  nudges = []
  sent = []
  owed = 'nothing'
  lastSaid = undefined
  background = []
})

test('nudges after 1, 5 and 15 times the wait, then asks the user', async () => {
  lastSaid = 'Tried twice.\nStuck because: the fixture repo is missing.'
  const nudge = idleNudge()
  for (const step of [1, 5, 15]) {
    goIdle(nudge)
    expect(clock.pending).toEqual([base * step])
    await elapse(base * step)
    carryOn(nudge)
  }
  expect(sent).toEqual([nudgeMessage, nudgeMessage, nudgeMessage])
  expect(comments).toEqual([])

  goIdle(nudge)
  await elapse(base)
  expect(sent).toHaveLength(3)
  expect(comments).toMatchObject([
    {
      kind: 'question',
      title: 'The Task Lead is stuck',
      purpose: { kind: 'idle-run' },
      body: 'the fixture repo is missing.\n\nIt stopped again after 3 nudges without asking you anything.',
      choices: ['Nudge again', 'Restart from the brief'],
    },
  ])
})

test('does not nudge while the Task Lead is owed something', async () => {
  owed = 'owed'
  const nudge = idleNudge()
  goIdle(nudge)
  await elapse(base)
  expect(sent).toEqual([])
  expect(clock.pending).toEqual([])
})

test('waits again while Ted is working for the Task Lead', async () => {
  owed = 'ted-working'
  const nudge = idleNudge()
  goIdle(nudge)
  await elapse(base)
  expect(sent).toEqual([])
  expect(clock.pending).toEqual([base])

  owed = 'nothing'
  await elapse(base)
  expect(sent).toEqual([nudgeMessage])
})

test('closes the question when the Task Lead carries on', async () => {
  nudges = [1, 2, 3].map(() => ({ runId: 'lead', at: new Date().toISOString() }))
  const nudge = idleNudge()
  goIdle(nudge)
  await elapse(base)
  expect(comments).toMatchObject([
    {
      body: 'It stopped again after 3 nudges without asking you anything, and it wrote no message.',
    },
  ])

  carryOn(nudge)
  expect(comments[0]?.answer).toMatchObject({ kind: 'answered', text: 'The Task Lead carried on.' })
  expect(clock.pending).toEqual([])
})
