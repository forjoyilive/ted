import type { Task } from '@ted/protocol'
import { expect, test } from 'vitest'
import type { MoveTaskInput, StoredFactory, StoredTask } from '../src/store/index.ts'
import {
  createFactoryMove,
  type FactoryMoveStore,
  reposSection,
} from '../src/tasks/factory-move.ts'
import { resolveWorkflow } from '../src/workflow/resolve.ts'

function moving() {
  const tasks = new Map<string, StoredTask>()
  const log: string[] = []
  const commits: MoveTaskInput[] = []
  const factories: StoredFactory[] = [
    { id: 'ted', key: 'TED', name: 'Ted', repo: 'acme/ted', cloneUrl: '', repos: [] },
    {
      id: 'web',
      key: 'WEB',
      name: 'Website',
      repo: 'acme/site',
      cloneUrl: '',
      repos: [{ repo: 'acme/site', name: 'site', cloneUrl: '' }],
    },
  ] as StoredFactory[]
  const add = (id: string, fields: Partial<StoredTask> = {}) =>
    tasks.set(id, {
      id,
      displayId: id.toUpperCase(),
      title: id,
      factoryId: 'ted',
      stage: 'backlog',
      runs: [],
      repos: [],
      ...fields,
    } as StoredTask)
  const find = (ref: string): StoredTask => {
    const task = tasks.get(ref)
    if (!task) throw new Error(`no Task ${ref}`)
    return task
  }
  const store: FactoryMoveStore = {
    getFactory: (id) => factories.find((f) => f.id === id),
    listFactories: () => factories,
    listTasks: () => [...tasks.values()],
    getTask: (id) => tasks.get(id),
    childrenOf: (id) => [...tasks.values()].flatMap((t) => (t.parentId === id ? [t.id] : [])),
    blockers: () => [],
    blockedBy: () => [],
    nextTaskNumber: () => 1,
    listComments: () => [],
    postComment: () => {
      throw new Error('no requests in these tests')
    },
    moveTask: (input) => {
      commits.push(input)
      return input.moves.map((m, i) => ({
        id: m.taskId,
        from: find(m.taskId).displayId,
        to: `WEB-${i + 1}`,
      }))
    },
    persisted: async () => {},
    getRun: () => undefined,
  }
  let discard = (task: StoredTask, verb: string) => {
    log.push(`discarded:${task.id}:${verb}`)
  }
  const move = createFactoryMove({
    store,
    find,
    publicTask: (id) => ({ ...find(id), statuses: [] }) as Task,
    holding: (_task, work) => work(),
    untilFree: async () => {},
    inFlight: {
      is: () => false,
      inHierarchyWork: () => false,
      mark: (ids, kind) => {
        log.push(`mark:${kind}:${[ids].flat().join(',')}`)
        return () => log.push(`unmark:${kind}`)
      },
    },
    requireIdle: () => {},
    resolveWorkflow: async () => ({ workflow: resolveWorkflow([]), layers: [] }),
    openRequests: () => [],
    taskLead: () => {
      throw new Error('no Task Lead in these tests')
    },
    discardStartedWork: async (task, verb) => {
      discard(task, verb)
      return task
    },
    queueStart: async (id, options) => {
      log.push(`queued:${id}:${JSON.stringify(options)}`)
      return true
    },
    pump: async () => {},
    wake: () => {},
    tellChat: async () => {},
  })
  return {
    add,
    move,
    log,
    commits,
    onDiscard: (fn: (task: StoredTask, verb: string) => void) => {
      discard = fn
    },
  }
}

test('a move records one commit and restarts the started Tasks', async () => {
  const { add, move, log, commits } = moving()
  add('a', { stage: 'work' })
  add('b', { parentId: 'a' })
  const plan = await move.movePlan('a', 'web')
  expect(plan.tasks.map((t) => [t.displayId, t.newDisplayId, t.startsLead])).toEqual([
    ['A', 'WEB-1', true],
    ['B', 'WEB-2', false],
  ])
  await move.moveToFactory('a', 'web', 'human')
  expect(commits.map((c) => c.moves)).toEqual([
    [
      { taskId: 'a', factoryId: 'web', started: true },
      { taskId: 'b', factoryId: 'web', started: false },
    ],
  ])
  expect(log).toEqual([
    'mark:hierarchy:a,b',
    'mark:deleting:a',
    'discarded:a:moved',
    'unmark:deleting',
    'unmark:hierarchy',
    'queued:a:{"keepRank":true}',
  ])
})

test('a move stops without recording anything when the Tasks under the root change during it', async () => {
  const { add, move, log, commits, onDiscard } = moving()
  add('a', { stage: 'work' })
  onDiscard((task, verb) => {
    log.push(`discarded:${task.id}:${verb}`)
    add('late', { parentId: 'a' })
  })
  await expect(move.moveToFactory('a', 'web', 'human')).rejects.toThrow(
    'The Tasks under A changed during the move, so it stopped. They are stopped in their Factory; try the move again.',
  )
  expect(commits).toEqual([])
  expect(log).toEqual([
    'mark:hierarchy:a',
    'mark:deleting:a',
    'discarded:a:moved',
    'unmark:deleting',
    'unmark:hierarchy',
  ])
})

test('a move refuses when the plan changed since the user saw it', async () => {
  const { add, move, log, commits } = moving()
  add('a', { stage: 'work' })
  await expect(move.moveToFactory('a', 'web', 'human', 'an older plan')).rejects.toThrow(
    'A or a Task under it changed since the move was shown, so nothing was moved.',
  )
  expect(commits).toEqual([])
  expect(log).toEqual(['mark:hierarchy:a', 'unmark:hierarchy'])
})

test('the Repos section is read from a Factory’s notes up to the next heading of its level', () => {
  const notes = [
    '# Website',
    'Intro.',
    '## Repos',
    '',
    'One repo, `acme/site`.',
    '### Layout',
    '- `src/pages`',
    '## Where things live',
    'Linear.',
  ].join('\n')
  expect(reposSection(notes)).toBe('One repo, `acme/site`.\n### Layout\n- `src/pages`')
  expect(reposSection('# Repos\nacme/app')).toBe('acme/app')
  expect(reposSection('## Notes\nNothing here')).toBeUndefined()
  expect(reposSection('## Repos\n\n## Next')).toBeUndefined()
  expect(reposSection(undefined)).toBeUndefined()
  expect(reposSection(`## Repos\n${'x'.repeat(3000)}`)?.length).toBe(2000)
})
