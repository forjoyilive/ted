import { createHash } from 'node:crypto'
import type { TaskHierarchy, TaskHierarchyPreview } from '@ted/protocol'
import { RequestError } from '../errors.ts'
import type { StoredTask, TedStore } from '../store/index.ts'
import { type HierarchyMember, type HierarchyView, hierarchyChangedText } from './hierarchy-text.ts'
import { hierarchyRefusal, type InFlight } from './in-flight.ts'

interface Has {
  has(id: string): boolean
}

export type HierarchyStore = Pick<
  TedStore,
  | 'listTasks'
  | 'getTask'
  | 'childrenOf'
  | 'parentOf'
  | 'isMerged'
  | 'blockers'
  | 'queue'
  | 'mergePending'
  | 'madeParent'
  | 'waitForBlockers'
  | 'stopTask'
  | 'setStartRequested'
  | 'setTaskParent'
>

export interface HierarchyOptions {
  store: HierarchyStore
  find(ref: string): StoredTask
  inFlight: Pick<InFlight, 'busy' | 'inHierarchyWork'>
  hasLiveRun(task: StoredTask): boolean
  hasLiveLead(task: StoredTask): boolean
  beginning: Has
  stoppingByHand: Has
  mergeWatching(taskId: string): boolean
  removingFactories: Has
  statusOf(taskId: string): string | undefined
  wakeAfterRemoval(taskId: string): void
  archivedFamily(taskId: string): string[]
  tell(taskId: string, text: string): void
}

export interface HierarchyChange {
  release(): void
}

export interface Hierarchy {
  revision(factoryId: string): string
  read(task: StoredTask): TaskHierarchy
  preview(task: StoredTask): TaskHierarchyPreview
  view(taskId: string): HierarchyView
  descendants(taskId: string): string[]
  requireRevision(task: StoredTask, revision?: string): void
  requireIdle(ids: readonly string[]): void
  requireSafeParent(task: StoredTask): void
  changing(parent: StoredTask | undefined, checkParent: boolean): HierarchyChange
  setParent(task: StoredTask, parentId: string | null, revision?: string): string
  hold(ids: Iterable<string>): void
  tell(ids: readonly (string | undefined)[]): void
  carryOnOrStop(taskId: string): void
  wouldCycle(blockerId: string, taskId: string): string[] | undefined
}

export function unmergedBlockers(store: Pick<TedStore, 'blockers'>, taskId: string) {
  return store.blockers(taskId).filter((b) => !b.merged && !b.satisfied)
}

export function unfinishedChildren(store: Pick<TedStore, 'blockers'>, taskId: string): boolean {
  return store
    .blockers(taskId)
    .some((link) => link.kind === 'child' && !link.merged && !link.satisfied)
}

export function createHierarchy(options: HierarchyOptions): Hierarchy {
  const { store, find, inFlight } = options
  const blockersLeft = (taskId: string) => unmergedBlockers(store, taskId).length
  const queued = (taskId: string) => store.queue().some((entry) => entry.id === taskId)

  function revision(factoryId: string): string {
    return createHash('sha256')
      .update(
        JSON.stringify(
          store
            .listTasks()
            .filter((task) => task.factoryId === factoryId)
            .sort((a, b) => a.id.localeCompare(b.id))
            .map((task) => [
              task.id,
              task.parentId,
              task.childIds,
              task.stage,
              task.archived,
              task.blockedBy,
              task.status,
              task.runs,
              task.updatedAt,
              task.merged,
            ]),
        ),
      )
      .digest('hex')
  }

  function descendants(taskId: string): string[] {
    const found: string[] = []
    const seen = new Set([taskId])
    const walk = (id: string) => {
      for (const child of store.childrenOf(id)) {
        if (seen.has(child)) throw new RequestError(409, 'Task hierarchy contains a cycle')
        seen.add(child)
        found.push(child)
        walk(child)
      }
    }
    walk(taskId)
    return found
  }

  function member(taskId: string, depth = 0): HierarchyMember {
    const task = find(taskId)
    return {
      displayId: task.displayId,
      title: task.title,
      stage: task.stage,
      merged: store.isMerged(task.id),
      archived: task.archived !== undefined,
      children: depth > 20 ? [] : store.childrenOf(task.id).map((id) => member(id, depth + 1)),
    }
  }

  function view(taskId: string): HierarchyView {
    const task = find(taskId)
    const parentId = store.parentOf(task.id)
    return {
      displayId: task.displayId,
      parent: parentId === undefined ? undefined : member(parentId),
      children: store.childrenOf(task.id).map((id) => member(id)),
    }
  }

  function tell(ids: readonly (string | undefined)[]): void {
    for (const id of new Set(ids)) {
      if (id === undefined || !store.getTask(id) || !options.hasLiveLead(find(id))) continue
      options.tell(id, hierarchyChangedText(view(id)))
    }
  }

  function requireRevision(task: StoredTask, given?: string): void {
    if (!given || given !== revision(task.factoryId))
      throw new RequestError(
        409,
        'Hierarchy changed or was not confirmed; read the hierarchy preview and confirm again',
      )
  }

  function requireSafeParent(task: StoredTask): void {
    if (
      task.archived ||
      task.stage === 'done' ||
      options.hasLiveRun(task) ||
      inFlight.busy(task.id, ['hierarchy', 'deleting', 'transition', 'held']) ||
      options.beginning.has(task.id) ||
      options.stoppingByHand.has(task.id) ||
      options.mergeWatching(task.id) ||
      store.mergePending(task.id) ||
      !(task.stage === 'backlog' || queued(task.id) || task.stopped || task.waitsForBlockers)
    ) {
      throw new RequestError(
        409,
        `${task.displayId} cannot change its children now. ${task.stage === 'done' ? 'Done parents stay closed; use Unlink and restore for an archived child.' : task.archived ? 'Restore the parent first.' : 'Stop the parent and wait for its Runs, checks and transitions to finish, then try again.'}`,
      )
    }
  }

  function requireIdle(ids: readonly string[]): void {
    for (const id of ids) {
      if (inFlight.inHierarchyWork(id) || options.removingFactories.has(find(id).factoryId))
        throw hierarchyRefusal(find(id).displayId)
    }
  }

  function hold(ids: Iterable<string>): void {
    for (const id of ids) if (blockersLeft(id) > 0 && queued(id)) store.waitForBlockers(id)
  }

  function needsTheUser(taskId: string): boolean {
    const task = find(taskId)
    const status = options.statusOf(taskId)
    return task.preparation === 'ready' || status === 'failed' || status === 'waiting-on-you'
  }

  function carryOnOrStop(taskId: string): void {
    const task = find(taskId)
    if (
      blockersLeft(taskId) > 0 ||
      needsTheUser(taskId) ||
      !(task.waitsForBlockers || queued(taskId))
    ) {
      store.stopTask(taskId, { runs: 0, why: 'blockers-removed' })
    } else if (task.waitsForBlockers) {
      options.wakeAfterRemoval(taskId)
    }
  }

  function release(taskId: string, wasBlocked: boolean): void {
    const task = find(taskId)
    if (!wasBlocked) return
    if (
      blockersLeft(taskId) > 0 &&
      (task.preparation !== 'ready' || store.childrenOf(taskId).length > 0)
    )
      return
    if (
      blockersLeft(taskId) === 0 &&
      store.madeParent(taskId) &&
      store.childrenOf(taskId).some((c) => store.isMerged(c))
    ) {
      options.wakeAfterRemoval(taskId)
      return
    }
    if (task.stage === 'backlog') {
      if (task.startRequested && blockersLeft(taskId) === 0) {
        options.wakeAfterRemoval(taskId)
        return
      }
      if (task.startRequested) store.setStartRequested(taskId, false)
      store.stopTask(taskId, { runs: 0, why: 'blockers-removed' })
    } else if (
      (task.preparation === 'ready' || task.waitsForBlockers || queued(taskId)) &&
      !options.hasLiveLead(task) &&
      !task.archived
    )
      carryOnOrStop(taskId)
  }

  function changing(parent: StoredTask | undefined, checkParent: boolean): HierarchyChange {
    if (parent && checkParent) requireSafeParent(parent)
    const wasBlocked = parent !== undefined && blockersLeft(parent.id) > 0
    return {
      release: () => {
        if (parent) release(parent.id, wasBlocked)
      },
    }
  }

  function wouldCycle(blockerId: string, taskId: string): string[] | undefined {
    const seen = new Set<string>()
    const walk = (id: string): string[] | undefined => {
      if (id === taskId) return [id]
      if (seen.has(id)) return undefined
      seen.add(id)
      for (const link of store.blockers(id)) {
        const rest = walk(link.blockerId)
        if (rest) return [id, ...rest]
      }
      return undefined
    }
    return walk(blockerId)
  }

  function setParent(task: StoredTask, parentId: string | null, given?: string): string {
    requireRevision(task, given)
    const parent = parentId === null ? undefined : find(parentId)
    const old = task.parentId ? find(task.parentId) : undefined
    requireIdle([task.id, ...[old, parent].flatMap((t) => (t ? [t.id] : []))])
    if (parent?.factoryId !== undefined && parent.factoryId !== task.factoryId)
      throw new RequestError(409, 'Parent and child must belong to the same Factory')
    if (parent?.id === task.id) throw new RequestError(409, 'A Task cannot parent itself')
    if (parent?.id === old?.id) return task.id
    if (old) requireSafeParent(old)
    if (parent) {
      requireSafeParent(parent)
      if (wouldCycle(task.id, parent.id))
        throw new RequestError(409, 'Parent link would create a hierarchy or blocker cycle')
    }
    const change = changing(old, false)
    store.setTaskParent(task.id, parent?.id ?? null)
    change.release()
    if (parent) hold([parent.id])
    tell([task.id, old?.id, parent?.id])
    return task.id
  }

  return {
    revision,
    read: (task) => ({
      parentId: task.parentId ?? null,
      childIds: store.childrenOf(task.id),
      revision: revision(task.factoryId),
    }),
    preview: (task) => ({
      revision: revision(task.factoryId),
      descendants: descendants(task.id).map((id) => {
        const child = find(id)
        return { id, displayId: child.displayId, title: child.title }
      }),
      archivedWith: task.archived ? options.archivedFamily(task.id) : [],
    }),
    view,
    descendants,
    requireRevision,
    requireIdle,
    requireSafeParent,
    changing,
    setParent,
    hold,
    tell,
    carryOnOrStop,
    wouldCycle,
  }
}
