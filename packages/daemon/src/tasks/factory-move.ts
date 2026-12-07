import type {
  Comment,
  MoveAsk,
  OtherFactory,
  RequestMoveRequest,
  Task,
  TaskMoved,
  TaskMovePlan,
  TaskMovePlanTask,
  TaskMovePullRequest,
  TaskMoveRef,
} from '@ted/protocol'
import {
  keepMoveChoice,
  moveChoice,
  movePlanKey,
  moveRefusal,
  moveRefusals,
  parseLinearUrl,
} from '@ted/protocol'
import { RequestError } from '../errors.ts'
import { redactSecrets } from '../redact.ts'
import type { MoveTaskInput, StoredFactory, StoredTask, TedStore } from '../store/index.ts'
import type { WorkflowResolution } from '../workflow/workflows.ts'
import type { InFlight } from './in-flight.ts'
import { factoryRepos } from './repos.ts'
import { sourceClash } from './sources.ts'
import type { Caller } from './tasks.ts'

const maxReposSection = 2000

export function reposSection(notes: string | undefined): string | undefined {
  if (notes === undefined) return undefined
  const lines = notes.split('\n')
  const start = lines.findIndex((line) => /^#{1,6}\s+Repos\s*$/i.test(line.trim()))
  if (start === -1) return undefined
  const level = lines[start]?.trim().match(/^#+/)?.[0].length ?? 1
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    const heading = line.trim().match(/^(#{1,6})\s/)
    if (heading?.[1] !== undefined && heading[1].length <= level) break
    body.push(line)
  }
  const text = body.join('\n').trim()
  if (text === '') return undefined
  return text.length > maxReposSection ? `${text.slice(0, maxReposSection - 1)}…` : text
}

export function openPullRequestsOf(task: StoredTask): TaskMovePullRequest[] {
  return task.repos.flatMap((r) =>
    r.pullRequest && r.pullRequest.state !== 'closed' && r.pullRequest.state !== 'merged'
      ? [{ repo: r.repo, number: r.pullRequest.number }]
      : [],
  )
}

export function joinIds(ids: readonly string[]): string {
  if (ids.length <= 1) return ids[0] ?? ''
  return `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}`
}

function moveRef(task: Pick<Task, 'id' | 'displayId' | 'title'>): TaskMoveRef {
  return { id: task.id, displayId: task.displayId, title: task.title }
}

function trackerName(task: Task): string | undefined {
  if (!task.source) return undefined
  if (task.source.asana) return 'Asana'
  if (task.source.github) return 'GitHub'
  return parseLinearUrl(task.source.url) ? 'Linear' : undefined
}

function sameMembers(a: readonly StoredTask[], b: readonly StoredTask[]): boolean {
  const ids = new Set(a.map((t) => t.id))
  return a.length === b.length && b.every((t) => ids.has(t.id))
}

export type FactoryMoveStore = Pick<
  TedStore,
  | 'getFactory'
  | 'listFactories'
  | 'listTasks'
  | 'getTask'
  | 'childrenOf'
  | 'blockers'
  | 'blockedBy'
  | 'nextTaskNumber'
  | 'listComments'
  | 'postComment'
  | 'moveTask'
  | 'persisted'
  | 'getRun'
>

export interface FactoryMoveDeps {
  store: FactoryMoveStore
  find(ref: string): StoredTask
  publicTask(id: string): Task
  holding<T>(task: Task, work: () => Promise<T>): Promise<T>
  untilFree(taskId: string): Promise<void>
  inFlight: Pick<InFlight, 'is' | 'inHierarchyWork' | 'mark'>
  requireIdle(ids: readonly string[]): void
  resolveWorkflow(
    factory: StoredFactory,
    options?: { fetch?: boolean },
  ): Promise<WorkflowResolution>
  openRequests(taskId: string): Comment[]
  taskLead(ref: string, caller: Caller, does: string): { task: StoredTask; runId: string }
  discardStartedWork(task: StoredTask, verb: 'reset' | 'moved'): Promise<StoredTask>
  queueStart(id: string, options: { keepRank?: boolean }): Promise<boolean>
  pump(): Promise<void>
  wake(): void
  tellChat(chatId: string, text: string): Promise<void>
}

export interface FactoryMove {
  requestMove(ref: string, caller: Caller, request: RequestMoveRequest): Promise<Comment>
  coordinatorAskMove(
    ref: string,
    request: RequestMoveRequest & { chatId: string },
  ): Promise<{ comment: Comment; factory: string }>
  otherFactories(caller: Caller): Promise<OtherFactory[]>
  movePlan(ref: string, factoryId: string, requestId?: string): Promise<TaskMovePlan>
  moveToFactory(
    ref: string,
    factoryId: string,
    by: 'human' | 'coordinator',
    planKey?: string,
  ): Promise<TaskMoved>
  pickUpReason(task: StoredTask, from: string): { heading: string; why: string }
}

interface MovePlanned {
  plan: TaskMovePlan
  root: StoredTask
  members: StoredTask[]
  unlink: { taskId: string; blockerId: string }[]
}

export function createFactoryMove(deps: FactoryMoveDeps): FactoryMove {
  const { store, find, publicTask, holding, inFlight } = deps

  function factoryNamed(name: string): StoredFactory {
    const factory =
      store.getFactory(name) ??
      store.listFactories().find((f) => f.key.toUpperCase() === name.toUpperCase())
    if (!factory)
      throw new RequestError(
        404,
        `No Factory with the key ${name}. Run \`ted factories\` to see them.`,
      )
    return factory
  }

  async function postMoveRequest(
    task: StoredTask,
    factoryName: string,
    reason: string,
    asker: { kind: 'task-lead'; runId: string } | { kind: 'coordinator'; chatId: string },
  ): Promise<{ comment: Comment; factory: string }> {
    const factory = factoryNamed(factoryName)
    return holding(task, async () => {
      const now = find(task.id)
      if (deps.openRequests(now.id).some((c) => c.move))
        throw new RequestError(409, `${now.displayId} already has an open move request`)
      const { plan } = await planMove(now.id, factory.id)
      if (plan.refusal !== undefined) throw new RequestError(409, plan.refusal)
      const move: MoveAsk = {
        factoryId: factory.id,
        reason: redactSecrets(reason),
        askedBy: asker.kind,
        ...(asker.kind === 'coordinator' && { chatId: asker.chatId }),
      }
      const comment = store.postComment({
        taskId: now.id,
        kind: 'question',
        author: asker.kind === 'task-lead' ? { kind: 'run', runId: asker.runId } : { kind: 'ted' },
        title: `Move ${now.displayId} to ${factory.name}?`,
        body: move.reason,
        choices: [moveChoice, keepMoveChoice],
        move,
      })
      await store.persisted()
      return { comment, factory: factory.name }
    })
  }

  async function requestMove(
    ref: string,
    caller: Caller,
    request: RequestMoveRequest,
  ): Promise<Comment> {
    const { task, runId } = deps.taskLead(ref, caller, 'asks to move its Task')
    const { comment } = await postMoveRequest(task, request.factory, request.reason, {
      kind: 'task-lead',
      runId,
    })
    return comment
  }

  function coordinatorAskMove(
    ref: string,
    request: RequestMoveRequest & { chatId: string },
  ): Promise<{ comment: Comment; factory: string }> {
    return postMoveRequest(find(ref), request.factory, request.reason, {
      kind: 'coordinator',
      chatId: request.chatId,
    })
  }

  async function otherFactories(caller: Caller): Promise<OtherFactory[]> {
    const taskId = caller.kind === 'run' ? store.getRun(caller.runId)?.taskId : undefined
    if (taskId === undefined) throw new RequestError(403, 'only a Task Lead lists other Factories')
    const { task } = deps.taskLead(taskId, caller, 'lists other Factories')
    const others = store.listFactories().filter((f) => f.id !== task.factoryId)
    return Promise.all(
      others.map(async (factory): Promise<OtherFactory> => {
        const resolution = await deps
          .resolveWorkflow(factory, { fetch: false })
          .catch(() => undefined)
        const section = reposSection(resolution?.workflow.notes)
        const names = resolution
          ? factoryRepos(resolution.workflow, factory).map((entry) => entry.name)
          : []
        const repos = section ?? (names.length > 0 ? names.join(', ') : undefined)
        return {
          id: factory.id,
          key: factory.key,
          name: factory.name,
          ...(repos !== undefined && { repos }),
        }
      }),
    )
  }

  async function planMove(
    ref: string,
    factoryId: string,
    answering?: string,
  ): Promise<MovePlanned> {
    const root = find(ref)
    const target = store.getFactory(factoryId)
    if (!target) throw new RequestError(404, `no Factory ${factoryId}`)
    const members: StoredTask[] = []
    const visit = (task: StoredTask) => {
      members.push(task)
      for (const child of store.childrenOf(task.id)) visit(find(child))
    }
    visit(root)
    const inMove = new Set(members.map((m) => m.id))
    const refusal = (): string | undefined => {
      if (root.factoryId === target.id) return `${root.displayId} is already in ${target.name}`
      for (const member of members) {
        const refused = moveRefusal(publicTask(member.id))
        if (refused === undefined) continue
        return member.id === root.id
          ? `${root.displayId} ${moveRefusals[refused]}, so it can’t move`
          : `${member.displayId} is under ${root.displayId} and ${moveRefusals[refused]}, so it can’t move, and ${root.displayId} can’t move without it. Detach ${member.displayId} first, then try again.`
      }
      const everyTask = store.listTasks()
      for (const member of members) {
        if (!member.source) continue
        const clash = sourceClash(everyTask, target.id, member.source.url)
        if (clash) {
          return `${target.name} already tracks ${member.displayId}’s source as ${clash.task.displayId}, so ${member.displayId} can’t move there`
        }
      }
      return undefined
    }
    const refused = refusal()
    const resolution = await deps.resolveWorkflow(target)
    const repos = factoryRepos(resolution.workflow, target).map((entry) => entry.name)
    const lands = resolution.workflow.next('backlog') ?? 'backlog'
    const first = store.nextTaskNumber(target.id)
    const unlink: MovePlanned['unlink'] = []
    const tasks = members.map((member, index): TaskMovePlanTask => {
      const blockers = store
        .blockers(member.id)
        .filter((b) => b.kind === undefined && !inMove.has(b.blockerId))
      const blocked = store.blockedBy(member.id).filter((id) => !inMove.has(id))
      unlink.push(
        ...blockers.map((b) => ({ taskId: member.id, blockerId: b.blockerId })),
        ...blocked.map((id) => ({ taskId: id, blockerId: member.id })),
      )
      const started = member.stage !== 'backlog'
      const tracker = trackerName(member)
      return {
        ...moveRef(member),
        newDisplayId: `${target.key}-${first + index}`,
        stage: member.stage,
        lands: started ? lands : 'backlog',
        startsLead: started,
        worktrees: member.repos.filter((r) => !r.removed).length,
        branches: [...new Set(member.repos.map((r) => r.branch))],
        pullRequests: openPullRequestsOf(member),
        openRequests: store
          .listComments(member.id)
          .filter((c) => c.kind !== 'note' && c.answer === undefined && c.id !== answering).length,
        unlinked: [
          ...blockers.map((b) => ({ ...moveRef(find(b.blockerId)), blocks: true })),
          ...blocked.map((id) => ({ ...moveRef(find(id)), blocks: false })),
        ],
        ...(tracker !== undefined && { trackerSync: tracker }),
      }
    })
    const parent = root.parentId === undefined ? undefined : store.getTask(root.parentId)
    return {
      root,
      members,
      unlink,
      plan: {
        factoryId: target.id,
        factoryName: target.name,
        repos,
        tasks,
        ...(parent && { leavesParent: moveRef(parent) }),
        ...(refused !== undefined && { refusal: refused }),
      },
    }
  }

  async function movePlan(
    ref: string,
    factoryId: string,
    requestId?: string,
  ): Promise<TaskMovePlan> {
    return (await planMove(ref, factoryId, requestId)).plan
  }

  function refuseBusyMove(task: StoredTask): void {
    if (inFlight.is(task.id, 'checking')) {
      throw new RequestError(
        409,
        `${task.displayId}’s checks are running; try again when they finish`,
      )
    }
    if (inFlight.inHierarchyWork(task.id)) {
      throw new RequestError(409, `${task.displayId} is being deleted, reset or moved`)
    }
  }

  function holdingAll<T>(list: readonly StoredTask[], work: () => Promise<T>): Promise<T> {
    const [first, ...rest] = list
    return first ? holding(first, () => holdingAll(rest, work)) : work()
  }

  async function discardForMove(task: StoredTask): Promise<void> {
    const id = task.id
    if (task.stage === 'backlog' && task.runs.length === 0 && task.repos.length === 0) return
    const done = inFlight.mark(id, 'deleting')
    try {
      await deps.discardStartedWork(find(id), 'moved')
    } finally {
      done()
    }
  }

  async function moveToFactory(
    ref: string,
    factoryId: string,
    by: 'human' | 'coordinator',
    planKey?: string,
  ): Promise<TaskMoved> {
    const first = await planMove(ref, factoryId)
    if (first.plan.refusal !== undefined) throw new RequestError(409, first.plan.refusal)
    for (const member of first.members) refuseBusyMove(member)
    for (const member of first.members) await deps.untilFree(member.id)
    const moved = await holdingAll(
      first.members.map((m) => find(m.id)),
      async () => {
        const parentId = first.root.parentId
        const affected = [
          ...first.members.map((m) => m.id),
          ...(parentId === undefined ? [] : [parentId]),
        ]
        deps.requireIdle(affected)
        const hierarchyDone = inFlight.mark(affected, 'hierarchy')
        try {
          return await moveHeld(first, factoryId, by, planKey)
        } finally {
          hierarchyDone()
        }
      },
    )
    for (const member of moved.members) {
      if (member.stage === 'backlog') continue
      await deps.queueStart(member.id, { keepRank: true })
    }
    await deps.pump()
    deps.wake()
    return { task: publicTask(first.root.id), moved: moved.moved }
  }

  async function moveHeld(
    first: MovePlanned,
    factoryId: string,
    by: 'human' | 'coordinator',
    planKey: string | undefined,
  ): Promise<{ members: StoredTask[]; moved: TaskMoved['moved'] }> {
    const changed = (planned: MovePlanned) =>
      !sameMembers(planned.members, first.members) ||
      (planKey !== undefined && movePlanKey(planned.plan) !== planKey)
    const ready = await planMove(first.root.id, factoryId)
    if (ready.plan.refusal !== undefined) throw new RequestError(409, ready.plan.refusal)
    if (changed(ready)) {
      throw new RequestError(
        409,
        `${first.root.displayId} or a Task under it changed since the move was shown, so nothing was moved. Look at the move again.`,
      )
    }
    for (const member of ready.members) {
      if (inFlight.is(member.id, 'checking')) {
        throw new RequestError(
          409,
          `${member.displayId}’s checks are running; try again when they finish`,
        )
      }
    }
    for (const member of ready.members) await discardForMove(member)
    const { plan, root, members, unlink } = await planMove(first.root.id, factoryId)
    if (plan.refusal !== undefined) throw new RequestError(409, plan.refusal)
    if (!sameMembers(members, first.members)) {
      throw new RequestError(
        409,
        `The Tasks under ${root.displayId} changed during the move, so it stopped. They are stopped in their Factory; try the move again.`,
      )
    }
    const name = plan.factoryName
    const to = new Map(plan.tasks.map((t) => [t.id, t.newDisplayId]))
    const notes: MoveTaskInput['notes'] = []
    for (const planned of plan.tasks) {
      if (planned.unlinked.length > 0) {
        notes.push({
          taskId: planned.id,
          body: `Moving to ${name} removed the blocker links with ${joinIds(planned.unlinked.map((t) => t.displayId))}.`,
        })
      }
    }
    for (const { taskId, blockerId } of unlink) {
      const moved = to.has(taskId) ? taskId : blockerId
      const other = moved === taskId ? blockerId : taskId
      const from = plan.tasks.find((t) => t.id === moved)
      if (!from) continue
      notes.push({
        taskId: other,
        body:
          moved === blockerId
            ? `${from.displayId} moved to ${name} as ${from.newDisplayId}, so it no longer blocks this Task.`
            : `${from.displayId} moved to ${name} as ${from.newDisplayId}, so this Task no longer blocks it.`,
      })
    }
    if (plan.leavesParent) {
      notes.push(
        {
          taskId: root.id,
          body: `Moving to ${name} took this Task out from under ${plan.leavesParent.displayId}.`,
        },
        {
          taskId: plan.leavesParent.id,
          body: `${root.displayId} moved to ${name} as ${to.get(root.id)}, so it is no longer under this Task and this Task doesn’t wait for it.`,
        },
      )
    }
    const withdrawn = members.flatMap((m) =>
      deps
        .openRequests(m.id)
        .flatMap((c) =>
          c.move?.askedBy === 'coordinator' && c.move.chatId !== undefined
            ? [{ chatId: c.move.chatId, displayId: m.displayId }]
            : [],
        ),
    )
    const moved = store.moveTask({
      moves: members.map((m) => ({ taskId: m.id, factoryId, started: m.stage !== 'backlog' })),
      unlink,
      ...(plan.leavesParent && { leaveParent: root.id }),
      notes,
      by,
    })
    await store.persisted()
    for (const ask of withdrawn) {
      const to = moved.find((m) => m.from === ask.displayId)?.to ?? ask.displayId
      await deps.tellChat(
        ask.chatId,
        `Your request to move ${ask.displayId} was withdrawn: the user moved it to ${name} as ${to} before answering it.`,
      )
    }
    return { members, moved }
  }

  function pickUpReason(task: StoredTask, from: string) {
    const asked = store
      .listComments(task.id)
      .findLast(
        (c) =>
          c.move &&
          c.title?.startsWith(`Move ${from} to `) &&
          c.answer?.kind === 'answered' &&
          c.answer.choice === moveChoice,
      )
    const who = asked?.move?.askedBy === 'coordinator' ? 'A Coordinator' : 'The previous Task Lead'
    const approved = asked?.move
      ? ` ${who} asked for the move and the user approved it. The reason given: “${asked.move.reason}”`
      : ''
    const factory = store.getFactory(task.factoryId)
    if (!factory) throw new RequestError(409, `${task.displayId}’s Factory has no repo`)
    return {
      heading: 'Picking up after a move to another Factory',
      why: `This Task moved from ${from} to ${task.displayId}, in the ${factory.name} Factory.${approved} Ted removed the old worktree, branch and pull requests, so the work starts again from this Factory’s repos. Anything the brief or the conversation says about files, commits or pull requests refers to the old Factory.`,
    }
  }

  return { requestMove, coordinatorAskMove, otherFactories, movePlan, moveToFactory, pickUpReason }
}
