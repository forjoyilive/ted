import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { AgentStageId } from '@ted/protocol'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  type NewStageEntry,
  openStore,
  type StoredTask,
  type TedStore,
} from '../src/store/index.ts'
import { createSignOffs, type SignOffs } from '../src/tasks/sign-offs.ts'
import {
  type OvernightGuard,
  type ResolvedWorkflow,
  resolveWorkflow,
  withForcedGates,
} from '../src/workflow/resolve.ts'
import { makeOriginRepo } from './helpers.ts'

const execFileAsync = promisify(execFile)
const entry: NewStageEntry = { stageFile: { layer: 'ted', path: 'work.md' }, layers: [], order: [] }
const review: AgentStageId = 'review'

let dir: string
let worktree: string
let store: TedStore
let signOffs: SignOffs
let asked: (OvernightGuard | undefined)[]
let primaryName: string

const git = (...args: string[]) =>
  execFileAsync('git', args, {
    cwd: worktree,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).then(({ stdout }) => stdout.trim())

const commit = async (file: string, content: string) => {
  await mkdir(path.dirname(path.join(worktree, file)), { recursive: true })
  await writeFile(path.join(worktree, file), content)
  await git('add', file)
  await git('commit', '-m', `change ${file}`)
  return git('rev-parse', 'HEAD')
}

const plainWorkflow = (): ResolvedWorkflow => {
  const workflow = resolveWorkflow([])
  workflow.order = ['work', 'validate', 'review', 'merge']
  workflow.stages = ['work', 'validate', 'review', 'merge']
  workflow.settings.stages.review = { gate: true }
  return workflow
}

const find = (id: string): StoredTask => {
  const task = store.getTask(id)
  if (!task) throw new Error(`missing Task ${id}`)
  return task
}

const reviewRow = async (id: string) =>
  (await signOffs.rows(id)).rows.find((row) => row.stage === review)

async function startedTask(stage: AgentStageId): Promise<string> {
  const { id } = await store.createTask({ title: 'Change it' })
  store.setTaskAutopilot(id, 'on')
  store.startTask({
    taskId: id,
    stage,
    branch: 'task',
    worktree,
    entry,
    repo: { name: 'widgets', repo: 'acme/widgets', copied: [], skipped: [] },
  })
  return id
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ted-sign-offs-'))
  const origin = await makeOriginRepo(dir)
  worktree = path.join(dir, 'task')
  await execFileAsync('git', ['clone', '--quiet', origin, worktree])
  await git('checkout', '--quiet', '-b', 'task')
  store = await openStore({ directory: path.join(dir, 'store') })
  asked = []
  primaryName = 'widgets'
  signOffs = createSignOffs({
    store,
    find,
    taskWorkflow: async (task, options) => {
      asked.push(options?.keepGates)
      const kept = options?.keepGates
      const workflow = withForcedGates(
        plainWorkflow(),
        kept === undefined ? task.forcedGates : [...task.forcedGates, review],
      )
      return {
        workflow:
          kept === undefined
            ? workflow
            : { ...workflow, overnightKept: { reason: kept, stages: [review] } },
        layers: [],
      }
    },
    primaryRepo: (task) => ({
      repo: task.repos.find((r) => !r.removed && r.name === primaryName),
      baseBranch: 'main',
      repos: 2,
    }),
    pullRequestTargets: async (task) =>
      task.repos.map((r) => ({
        name: r.name,
        repo: r.repo,
        branch: r.branch,
        worktree: r.worktree,
        url: '',
        base: 'main',
      })),
    visitStart: (task) =>
      store.listStageEntries(task.id).findLast((e) => e.stage === task.stage)?.at ?? '',
    openGateRequest: (task) =>
      store
        .listComments(task.id)
        .find((c) => c.gate && c.stage === task.stage && c.answer === undefined),
  })
})

afterEach(async () => {
  await store.close()
  await rm(dir, { recursive: true, force: true })
})

test('Autopilot turns an ordinary Sign-off off', async () => {
  const { id } = await store.createTask({ title: 'Ordinary' })
  store.setTaskAutopilot(id, 'on')
  expect(await signOffs.guard(find(id), plainWorkflow())).toBeUndefined()
  expect(await reviewRow(id)).toMatchObject({
    inherited: true,
    effective: false,
    required: false,
    overnight: true,
  })
})

test('a forced Sign-off stays on under Autopilot', async () => {
  const { id } = await store.createTask({ title: 'Forced', forcedGates: [review] })
  store.setTaskAutopilot(id, 'on')
  const row = await reviewRow(id)
  expect(row).toMatchObject({
    effective: true,
    required: true,
    locked: 'Required by Ted for this Task',
  })
  expect(row?.overnight).toBeUndefined()
})

test('a change to .ted/ keeps the Review Sign-off under Autopilot', async () => {
  await commit('.ted/workflow.yaml', 'stages: {}\n')
  const id = await startedTask('work')
  expect(await signOffs.guard(find(id), plainWorkflow())).toBe('settings')
  const { workflow } = await signOffs.workflowFor(find(id), { fetch: false })
  expect(asked).toContain('settings')
  expect(workflow.overnightKept).toMatchObject({ reason: 'settings', stages: [review] })
  expect(await reviewRow(id)).toMatchObject({ effective: true, required: true })
  expect((await reviewRow(id))?.overnight).toBeUndefined()
})

test('an approval stops covering the code after a new commit', async () => {
  const signed = await commit('src/widget.ts', 'export const widget = 1\n')
  const id = await startedTask('review')
  store.branchPushed(id, 'widgets', { commit: signed, ci: false, ciSignals: [] })
  store.pullRequestOpened(id, 'widgets', {
    number: 7,
    url: 'https://github.com/acme/widgets/pull/7',
    base: 'main',
  })
  store.pullRequestSignedOff(id, 'widgets', signed)
  const workflow = plainWorkflow()
  const request = store.postComment({
    taskId: id,
    kind: 'signoff',
    author: { kind: 'ted' },
    body: 'Ready for review',
    gate: { approveLabel: 'Approve' },
  })
  expect(request.stage).toBe(review)
  signOffs.requested(id, request.id, await signOffs.commitsToCover(find(id), workflow))
  const answered = store.answerComment(request.id, {
    kind: 'approved',
    at: new Date().toISOString(),
  })
  await signOffs.approved(find(id), answered, workflow)
  expect(await signOffs.stillCovers(find(id))).toBe(true)

  await commit('src/widget.ts', 'export const widget = 2\n')
  expect(await signOffs.stillCovers(find(id))).toBe(false)
})

test('an approval covers a Task whose only repo isn’t the Factory’s primary repo', async () => {
  primaryName = 'app'
  const signed = await commit('src/widget.ts', 'export const widget = 1\n')
  const id = await startedTask('review')
  store.branchPushed(id, 'widgets', { commit: signed, ci: false, ciSignals: [] })
  store.pullRequestOpened(id, 'widgets', {
    number: 7,
    url: 'https://github.com/acme/widgets/pull/7',
    base: 'main',
  })
  store.pullRequestSignedOff(id, 'widgets', signed)
  const workflow = plainWorkflow()
  const request = store.postComment({
    taskId: id,
    kind: 'signoff',
    author: { kind: 'ted' },
    body: 'Ready for review',
    gate: { approveLabel: 'Approve' },
  })
  expect(await signOffs.stillCovers(find(id))).toBe(false)
  signOffs.requested(id, request.id, await signOffs.commitsToCover(find(id), workflow))
  const answered = store.answerComment(request.id, {
    kind: 'approved',
    at: new Date().toISOString(),
  })
  await signOffs.approved(find(id), answered, workflow)
  expect(await signOffs.stillCovers(find(id))).toBe(true)
})

test('a Merge approval binds the signed-off commit of a repo that isn’t the primary', async () => {
  primaryName = 'app'
  const signed = await commit('src/widget.ts', 'export const widget = 1\n')
  const id = await startedTask('merge')
  store.branchPushed(id, 'widgets', { commit: signed, ci: false, ciSignals: [] })
  store.pullRequestOpened(id, 'widgets', {
    number: 7,
    url: 'https://github.com/acme/widgets/pull/7',
    base: 'main',
  })
  store.pullRequestSignedOff(id, 'widgets', signed)
  const request = store.postComment({
    taskId: id,
    kind: 'signoff',
    author: { kind: 'ted' },
    body: 'Ready to merge',
    gate: { approveLabel: 'Merge' },
  })
  expect(request.stage).toBe('merge')
  const answered = store.answerComment(request.id, {
    kind: 'approved',
    at: new Date().toISOString(),
  })
  await signOffs.approved(find(id), answered, plainWorkflow())
  expect(store.approvalsBoundToCommit(id, signed)).toEqual([request.id])
  expect(await signOffs.stillCovers(find(id))).toBe(true)

  await commit('src/widget.ts', 'export const widget = 2\n')
  expect(await signOffs.stillCovers(find(id))).toBe(true)
})
