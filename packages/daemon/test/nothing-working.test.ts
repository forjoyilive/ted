import type { TaskMarker, TaskRun } from '@ted/protocol'
import { describe, expect, test } from 'vitest'
import { type Clock, systemClock } from '../src/clock.ts'
import {
  looksIdle,
  type NothingWorkingView,
  watchNothingWorking,
} from '../src/tasks/nothing-working.ts'

const idleTask = (view: Partial<NothingWorkingView> = {}): NothingWorkingView => ({
  stage: 'validate',
  markers: [],
  runs: [],
  ...view,
})

const run = (state: TaskRun['state']): TaskRun => ({
  id: 'r',
  agent: 'claude',
  role: 'lead',
  name: 'Task Lead',
  state,
})

describe('looksIdle', () => {
  test('a Task in a working Stage with nothing running, waiting or queued', () => {
    expect(looksIdle(idleTask())).toBe(true)
    expect(looksIdle(idleTask({ stage: 'merge', runs: [run('finished')] }))).toBe(true)
  })

  const needsPlanning: TaskMarker = { kind: 'needs-planning' }
  test.each<Partial<NothingWorkingView>>([
    { stage: 'backlog' },
    { stage: 'done' },
    { archived: { at: '2026-12-11T19:00:00Z', ended: { kind: 'never-started' } } },
    { status: { kind: 'working' } },
    { status: { kind: 'queued', place: 1 } },
    { status: { kind: 'waiting-on-you' } },
    { status: { kind: 'stopped' } },
    { preparation: 'ready' },
    { checksActive: true },
    { markers: [needsPlanning] },
    { runs: [run('idle')] },
  ])('not while something else holds the Task: %j', (other) => {
    expect(looksIdle(idleTask(other))).toBe(false)
  })
})

describe('watchNothingWorking', () => {
  test('marks a Task only after it stays idle for the whole wait, and clears it once work starts', () => {
    let now = 0
    const clock: Clock = { ...systemClock, now: () => now }
    const idle = new Set(['a', 'b'])
    const marks: [string, boolean][] = []
    const watch = watchNothingWorking({
      clock,
      taskIds: () => ['a', 'b'],
      idle: (id) => idle.has(id),
      mark: (id, on) => marks.push([id, on]),
      afterMs: 300_000,
      checkEveryMs: 3_600_000,
    })
    try {
      watch.check()
      now = 299_999
      watch.check()
      expect(marks).toEqual([])
      idle.delete('b')
      now = 300_000
      watch.check()
      expect(marks).toEqual([['a', true]])
      idle.add('b')
      watch.check()
      expect(marks).toEqual([['a', true]])
      idle.delete('a')
      watch.check()
      expect(marks).toEqual([
        ['a', true],
        ['a', false],
      ])
    } finally {
      watch.stop()
    }
  })
})
