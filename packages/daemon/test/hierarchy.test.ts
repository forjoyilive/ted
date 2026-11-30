import { describe, expect, test } from 'vitest'
import type { BlockerLink, QueuedTask, StoredTask } from '../src/store/index.ts'
import { createHierarchy, type HierarchyStore, unfinishedChildren } from '../src/tasks/hierarchy.ts'
import type { InFlightKind } from '../src/tasks/in-flight.ts'

function family() {
  const tasks = new Map<string, StoredTask>()
  const manual = new Map<string, string[]>()
  const merged = new Set<string>()
  const queued: string[] = []
  const madeParents = new Set<string>()
  const pendingMerge = new Set<string>()
  const busy = new Map<string, InFlightKind[]>()
  const hierarchyWork = new Set<string>()
  const liveRuns = new Set<string>()
  const liveLeads = new Set<string>()
  const beginning = new Set<string>()
  const stoppingByHand = new Set<string>()
  const watching = new Set<string>()
  const removingFactories = new Set<string>()
  const statuses = new Map<string, string>()
  const log: string[] = []
  const told: string[] = []

  const find = (ref: string): StoredTask => {
    const task = tasks.get(ref)
    if (!task) throw new Error(`no Task ${ref}`)
    return task
  }
  const update = (id: string, fields: Partial<StoredTask>) =>
    tasks.set(id, { ...find(id), ...fields })
  const add = (id: string, fields: Partial<StoredTask> = {}) =>
    tasks.set(id, {
      id,
      displayId: id.toUpperCase(),
      title: id,
      factoryId: 'factory',
      stage: 'backlog',
      stopped: false,
      waitsForBlockers: false,
      startRequested: false,
      runs: [],
      ...fields,
    } as StoredTask)
  const setParent = (id: string, parentId: string | null) => {
    const { parentId: _old, ...rest } = find(id)
    tasks.set(id, parentId === null ? (rest as StoredTask) : { ...rest, parentId })
  }
  const childrenOf = (id: string) =>
    [...tasks.values()].flatMap((t) => (t.parentId === id ? [t.id] : []))
  const link = (id: string, extra: Partial<BlockerLink>): BlockerLink => ({
    blockerId: id,
    displayId: id.toUpperCase(),
    merged: merged.has(id),
    at: '2026-11-30T00:00:00.000Z',
    ...extra,
  })

  const store: HierarchyStore = {
    listTasks: () => [...tasks.values()],
    getTask: (ref) => tasks.get(ref),
    childrenOf,
    parentOf: (id) => tasks.get(id)?.parentId,
    isMerged: (id) => merged.has(id),
    blockers: (id) => [
      ...childrenOf(id).map((c) =>
        link(c, { kind: 'child', satisfied: find(c).archived !== undefined }),
      ),
      ...(manual.get(id) ?? []).map((b) => link(b, {})),
    ],
    queue: () => queued.map((id) => ({ id }) as QueuedTask),
    mergePending: (id) => pendingMerge.has(id),
    madeParent: (id) => madeParents.has(id),
    waitForBlockers: (id) => {
      log.push(`wait ${id}`)
      update(id, { waitsForBlockers: true })
      return find(id)
    },
    stopTask: (id, { why }) => {
      log.push(`stop ${id} ${why}`)
      return find(id)
    },
    setStartRequested: (id, value) => {
      log.push(`start requested ${id} ${value}`)
      update(id, { startRequested: value })
      return find(id)
    },
    setTaskParent: (id, parentId) => {
      log.push(`parent ${id} ${parentId}`)
      setParent(id, parentId)
      return find(id)
    },
  }

  const hierarchy = createHierarchy({
    store,
    find,
    inFlight: {
      busy: (id, kinds) => kinds.some((kind) => busy.get(id)?.includes(kind)),
      inHierarchyWork: (id) => hierarchyWork.has(id),
    },
    hasLiveRun: (task) => liveRuns.has(task.id),
    hasLiveLead: (task) => liveLeads.has(task.id),
    beginning,
    stoppingByHand,
    mergeWatching: (id) => watching.has(id),
    removingFactories,
    statusOf: (id) => statuses.get(id),
    wakeAfterRemoval: (id) => log.push(`wake ${id}`),
    archivedFamily: () => [],
    tell: (id) => told.push(id),
  })

  return {
    hierarchy,
    store,
    add,
    update,
    find,
    setParent,
    manual,
    merged,
    queued,
    madeParents,
    pendingMerge,
    busy,
    hierarchyWork,
    liveRuns,
    liveLeads,
    beginning,
    stoppingByHand,
    watching,
    removingFactories,
    statuses,
    log,
    told,
  }
}

type Family = ReturnType<typeof family>

describe('a parent is safe to change only while it is paused', () => {
  const stop = /Stop the parent and wait for its Runs, checks and transitions to finish/
  const refusals: [string, (f: Family) => void, RegExp][] = [
    [
      'archived',
      (f) => f.update('p', { archived: {} as NonNullable<StoredTask['archived']> }),
      /Restore the parent first/,
    ],
    ['Done', (f) => f.update('p', { stage: 'done' }), /Done parents stay closed/],
    ['running', (f) => f.liveRuns.add('p'), stop],
    ['in hierarchy work', (f) => f.busy.set('p', ['hierarchy']), stop],
    ['being deleted', (f) => f.busy.set('p', ['deleting']), stop],
    ['changing Stage', (f) => f.busy.set('p', ['transition']), stop],
    ['held', (f) => f.busy.set('p', ['held']), stop],
    ['starting', (f) => f.beginning.add('p'), stop],
    ['being stopped by hand', (f) => f.stoppingByHand.add('p'), stop],
    ['watched for a merge', (f) => f.watching.add('p'), stop],
    ['waiting to merge', (f) => f.pendingMerge.add('p'), stop],
    ['working', (f) => f.update('p', { stage: 'work' }), stop],
  ]

  test.each(refusals)('refuses a parent that is %s', (_, arrange, message) => {
    const f = family()
    f.add('p')
    arrange(f)
    expect(() => f.hierarchy.requireSafeParent(f.find('p'))).toThrow(message)
  })

  test('allows a parent in Backlog, queued, stopped or waiting for blockers', () => {
    const f = family()
    f.add('backlog')
    f.add('queued', { stage: 'work' })
    f.queued.push('queued')
    f.add('stopped', { stage: 'work', stopped: true })
    f.add('waiting', { stage: 'work', waitsForBlockers: true })
    for (const id of ['backlog', 'queued', 'stopped', 'waiting'])
      expect(() => f.hierarchy.requireSafeParent(f.find(id))).not.toThrow()
  })
})

describe('releasing a parent after a link goes', () => {
  function parentOf(children: string[], fields: Partial<StoredTask> = {}) {
    const f = family()
    f.add('p', fields)
    for (const c of children) f.add(c, { parentId: 'p' })
    return f
  }

  function unlink(f: Family, child: string) {
    const change = f.hierarchy.changing(f.find('p'), false)
    f.setParent(child, null)
    change.release()
  }

  test('does nothing for a parent that was not blocked', () => {
    const f = parentOf([])
    f.add('c')
    unlink(f, 'c')
    expect(f.log).toEqual([])
  })

  test('leaves a parent that is still blocked and not ready to go on', () => {
    const f = parentOf(['c1', 'c2'], { stage: 'work', waitsForBlockers: true })
    unlink(f, 'c1')
    expect(f.log).toEqual([])
  })

  test('wakes a split parent whose remaining children have merged', () => {
    const f = parentOf(['c1', 'c2'])
    f.madeParents.add('p')
    f.merged.add('c1')
    unlink(f, 'c2')
    expect(f.log).toEqual(['wake p'])
  })

  test('wakes a Backlog parent the user asked to start', () => {
    const f = parentOf(['c'], { startRequested: true })
    unlink(f, 'c')
    expect(f.log).toEqual(['wake p'])
  })

  test('stops a Backlog parent that still has a manual blocker and clears its start request', () => {
    const f = parentOf(['c'], { startRequested: true, preparation: 'ready' })
    f.manual.set('p', ['other'])
    f.add('other')
    unlink(f, 'c')
    expect(f.log).toEqual(['start requested p false', 'stop p blockers-removed'])
  })

  test('stops a Backlog parent nobody asked to start', () => {
    const f = parentOf(['c'])
    unlink(f, 'c')
    expect(f.log).toEqual(['stop p blockers-removed'])
  })

  test('carries on a working parent that was waiting for its children', () => {
    const f = parentOf(['c'], { stage: 'work', waitsForBlockers: true })
    unlink(f, 'c')
    expect(f.log).toEqual(['wake p'])
  })

  test('stops a working parent that needs the user', () => {
    const f = parentOf(['c'], { stage: 'work', waitsForBlockers: true })
    f.statuses.set('p', 'waiting-on-you')
    unlink(f, 'c')
    expect(f.log).toEqual(['stop p blockers-removed'])
  })

  test('leaves a queued working parent that was not waiting for blockers', () => {
    const f = parentOf(['c'], { stage: 'work' })
    f.queued.push('p')
    unlink(f, 'c')
    expect(f.log).toEqual([])
  })

  test('leaves a working parent whose Task Lead is live', () => {
    const f = parentOf(['c'], { stage: 'work', waitsForBlockers: true })
    f.liveLeads.add('p')
    unlink(f, 'c')
    expect(f.log).toEqual([])
  })
})

describe('setting a parent', () => {
  test('refuses a stale revision', () => {
    const f = family()
    f.add('p')
    f.add('c')
    const stale = f.hierarchy.revision('factory')
    f.add('other')
    expect(() => f.hierarchy.setParent(f.find('c'), 'p', stale)).toThrow(
      /Hierarchy changed or was not confirmed/,
    )
    expect(() => f.hierarchy.setParent(f.find('c'), 'p')).toThrow(
      /Hierarchy changed or was not confirmed/,
    )
    expect(f.log).toEqual([])
  })

  test('refuses a link that makes a cycle through a manual blocker', () => {
    const f = family()
    f.add('p')
    f.add('middle')
    f.add('c')
    f.manual.set('c', ['middle'])
    f.manual.set('middle', ['p'])
    expect(f.hierarchy.wouldCycle('c', 'p')).toEqual(['c', 'middle', 'p'])
    expect(() => f.hierarchy.setParent(f.find('c'), 'p', f.hierarchy.revision('factory'))).toThrow(
      /Parent link would create a hierarchy or blocker cycle/,
    )
    expect(f.log).toEqual([])
  })

  test('moves a child, releases the old parent, holds the new one and tells live Task Leads', () => {
    const f = family()
    f.add('old', { stage: 'work', waitsForBlockers: true })
    f.add('new', { stage: 'work' })
    f.queued.push('new')
    f.add('c', { parentId: 'old' })
    f.liveLeads.add('c')
    f.hierarchy.setParent(f.find('c'), 'new', f.hierarchy.revision('factory'))
    expect(f.log).toEqual(['parent c new', 'wake old', 'wait new'])
    expect(f.told).toEqual(['c'])
  })

  test('refuses while a Task in the change has hierarchy work underway', () => {
    const f = family()
    f.add('p')
    f.add('c')
    f.hierarchyWork.add('p')
    expect(() => f.hierarchy.setParent(f.find('c'), 'p', f.hierarchy.revision('factory'))).toThrow(
      /P has a hierarchy operation underway/,
    )
  })
})

test('only unmerged children that are not archived count as unfinished', () => {
  const f = family()
  f.add('p')
  f.add('merged', { parentId: 'p' })
  f.add('archived', { parentId: 'p', archived: {} as NonNullable<StoredTask['archived']> })
  f.add('manual')
  f.merged.add('merged')
  f.manual.set('p', ['manual'])
  expect(unfinishedChildren(f.store, 'p')).toBe(false)
  f.add('open', { parentId: 'p' })
  expect(unfinishedChildren(f.store, 'p')).toBe(true)
})
