import { handsOff, validates } from '@ted/protocol/stage'
import * as git from '../git.ts'
import { redactSecrets } from '../redact.ts'
import { worktreeFileScope } from '../regular-file.ts'
import type { StoredTask, TedStore } from '../store/index.ts'
import { messageOf } from '../text.ts'
import type { BaseConflict } from './base-conflict.ts'
import { clean } from './github-activity.ts'
import type { PullRequestTarget } from './pull-requests.ts'
import { oneLine } from './review-rounds.ts'

export interface AdoptedBase {
  repo: string
  base: string
  from: string
  to: string
}

export type BaseStep = 'current' | 'move' | 'own-commits' | 'clone-behind'

export function firstWorkEntry(to: string, entries: readonly { stage: string }[]): boolean {
  return handsOff(to) && !entries.some((entry) => handsOff(entry.stage))
}

export function baseStep(found: {
  head: string
  tip: string
  headInTip: boolean
  tipInClone: boolean
}): BaseStep {
  if (found.head === found.tip) return 'current'
  if (!found.headInTip) return 'own-commits'
  return found.tipInClone ? 'move' : 'clone-behind'
}

const named = (text: string) => redactSecrets(oneLine(text)).slice(0, 200)

export function latestBaseNote(moved: readonly AdoptedBase[], multiRepo: boolean): string {
  const [first] = moved
  if (!first) return ''
  const what = multiRepo
    ? moved.map((m) => `the ${named(m.repo)} branch to the latest ${named(m.base)}`).join(' and ')
    : `this Task’s branch to the latest ${named(first.base)}`
  const had = moved.length === 1 ? 'It had' : 'They had'
  return `Ted moved ${what} before Work started. ${had} no commits of this Task yet. Files may differ from what was read in the earlier Stages, so read a file again before you rely on what it said. If the dependencies changed, run the repo’s dependency install again.`
}

export type BaseMerge =
  | { repo: string; base: string; outcome: 'merged'; from: string; to: string; commit: string }
  | { repo: string; base: string; outcome: 'conflict' | 'uncommitted' | 'failed' }

export function returnedForCheck(
  from: string,
  to: string,
  latest: { to: string; cause?: string; at: string } | undefined,
  visitStart: string,
): boolean {
  return (
    validates(from) &&
    handsOff(to) &&
    latest !== undefined &&
    latest.cause === 'check' &&
    latest.to === to &&
    latest.at >= visitStart
  )
}

const before = 'before you call the failed check unrelated or file a repair Task'

function mergeSentence(result: BaseMerge, multiRepo: boolean): string {
  const branch = multiRepo ? `the ${named(result.repo)} branch` : 'this Task’s branch'
  const base = named(result.base)
  if (result.outcome === 'merged')
    return `Ted merged the latest ${base} into ${branch} on the way back to Work. If the failed check came from outside this Task, it may already be fixed there, so read the failure again against the merged code ${before}. If the dependencies changed, run the repo’s dependency install again.`
  if (result.outcome === 'conflict')
    return `Ted couldn’t merge the latest ${base} into ${branch}: they conflict. Merge ${base} yourself and resolve the conflicts ${before}.`
  if (result.outcome === 'uncommitted')
    return `Ted couldn’t merge the latest ${base} into ${branch} because the worktree has uncommitted changes. Commit your own work, then merge ${base} ${before}.`
  return `Ted couldn’t merge the latest ${base} into ${branch}. Merge ${base} yourself ${before}.`
}

export function mergedBaseNote(results: readonly BaseMerge[], multiRepo: boolean): string {
  return results.map((result) => mergeSentence(result, multiRepo)).join(' ')
}

export interface BaseTarget extends PullRequestTarget {
  pullRequest: StoredTask['repos'][number]['pullRequest']
  clone?: () => Promise<string>
}

export interface LatestBaseDeps {
  store: Pick<TedStore, 'baseAdopted' | 'baseMerged'> & {
    listStageEntries(taskId: string): readonly { stage: string }[]
    listSendBacks(taskId: string): readonly { to: string; cause?: string; at: string }[]
  }
  local: (taskId: string) => Promise<void>
  targets: (task: StoredTask) => Promise<BaseTarget[]>
  worktreesDir: string
  timeoutMs: number
}

export interface LatestBase {
  conflict(task: StoredTask): Promise<BaseConflict | undefined>
  enteringWork(task: StoredTask, to: string, visitStart: string): Promise<string | undefined>
  adopt(task: StoredTask): Promise<string | undefined>
  note(taskId: string): string | undefined
  keepNote(taskId: string, note: string): void
  noteDelivered(taskId: string): void
  fetchedTip(taskId: string, repo: string): string | undefined
  forget(taskId: string): void
}

const manyRepos = (task: StoredTask) => task.repos.filter((r) => !r.removed).length > 1

export function createLatestBase(deps: LatestBaseDeps): LatestBase {
  const { store, timeoutMs } = deps
  const tips = new Map<string, string>()
  const notes = new Map<string, string>()
  const tipKey = (taskId: string, repo: string) => `${taskId}\n${repo}`

  async function fetchTip(target: BaseTarget) {
    const head = await git.headCommit(target.worktree)
    const tracked = () =>
      git.revParse(target.worktree, `origin/${target.base}`).catch(() => undefined)
    const known = await tracked()
    const tip = await git.fetchBranch(target.worktree, {
      url: target.url,
      branch: target.base,
      haves: [head, ...(known === undefined ? [] : [known])],
      timeoutMs,
    })
    const contains = async () => {
      const at = await tracked()
      return at !== undefined && (at === tip || (await git.isAncestor(target.worktree, tip, at)))
    }
    const inClone = async () => {
      if (await contains()) return true
      if (!target.clone) return false
      await git.fetch(await target.clone(), timeoutMs)
      return contains()
    }
    return { head, tip, inClone }
  }

  async function conflict(task: StoredTask): Promise<BaseConflict | undefined> {
    await deps.local(task.id)
    for (const target of await deps.targets(task)) {
      if (target.pullRequest?.state === 'merged') continue
      try {
        const { head, tip } = await fetchTip(target)
        tips.set(tipKey(task.id, target.name), tip)
        const files = await git.mergeConflicts(target.worktree, { ours: head, theirs: tip })
        if (files !== undefined && files.length > 0) {
          return { name: target.name, base: target.base, tip, files }
        }
      } catch (error) {
        console.error(
          `couldn’t check ${task.displayId}’s ${target.name} against ${target.base}:`,
          redactSecrets(messageOf(error)),
        )
      }
    }
    return undefined
  }

  async function adopt(task: StoredTask): Promise<string | undefined> {
    const moved: AdoptedBase[] = []
    try {
      await deps.local(task.id)
      for (const target of await deps.targets(task)) {
        try {
          if (!target.clone || target.pullRequest !== undefined) continue
          await worktreeFileScope(deps.worktreesDir, target.worktree)
          const { head, tip, inClone } = await fetchTip(target)
          if (tip === head) continue
          const headInTip = await git.isAncestor(target.worktree, head, tip)
          const tipInClone = headInTip && (await inClone())
          const step = baseStep({ head, tip, headInTip, tipInClone })
          if (step === 'clone-behind') {
            console.error(
              `left ${task.displayId}’s ${target.name} where it was: Ted’s clone doesn’t have the latest ${redactSecrets(clean(target.base, 200))}`,
            )
          }
          if (step !== 'move') continue
          await worktreeFileScope(deps.worktreesDir, target.worktree)
          if ((await git.headCommit(target.worktree)) !== head) continue
          if (!(await git.moveBranchTo(target.worktree, tip, head))) continue
          tips.set(tipKey(task.id, target.name), tip)
          moved.push({ repo: target.name, base: clean(target.base, 200), from: head, to: tip })
        } catch (error) {
          console.error(
            `couldn’t move ${task.displayId}’s ${target.name} to the latest ${redactSecrets(clean(target.base, 200))}:`,
            redactSecrets(messageOf(error)),
          )
        }
      }
      if (moved.length === 0) return undefined
      store.baseAdopted(task.id, moved)
      return latestBaseNote(moved, manyRepos(task))
    } catch (error) {
      console.error(
        `couldn’t move ${task.displayId} to the latest base branch:`,
        redactSecrets(messageOf(error)),
      )
      return moved.length > 0 ? latestBaseNote(moved, manyRepos(task)) : undefined
    }
  }

  async function merge(task: StoredTask): Promise<string | undefined> {
    const results: BaseMerge[] = []
    try {
      await deps.local(task.id)
      for (const target of await deps.targets(task)) {
        const base = clean(target.base, 200)
        const failed = (outcome: 'conflict' | 'uncommitted' | 'failed') =>
          results.push({ repo: target.name, base, outcome })
        try {
          if (!target.clone || target.pullRequest?.state === 'merged') continue
          await worktreeFileScope(deps.worktreesDir, target.worktree)
          const { head, tip, inClone } = await fetchTip(target)
          if (tip === head || (await git.isAncestor(target.worktree, tip, head))) continue
          if (!(await inClone())) {
            failed('failed')
            continue
          }
          const prepared = await git.prepareIncorporation(
            target.worktree,
            tip,
            `Merge the latest ${base} after a failed check`,
          )
          if (prepared.commit === head) continue
          await worktreeFileScope(deps.worktreesDir, target.worktree)
          if (
            (await git.headCommit(target.worktree)) !== head ||
            !(await git.moveBranchTo(target.worktree, prepared.commit, head))
          ) {
            failed('failed')
            continue
          }
          tips.set(tipKey(task.id, target.name), tip)
          results.push({
            repo: target.name,
            base,
            outcome: 'merged',
            from: head,
            to: tip,
            commit: prepared.commit,
          })
        } catch (error) {
          if (error instanceof git.IncorporationConflictError) failed('conflict')
          else if (error instanceof git.UncommittedChangesError) failed('uncommitted')
          else {
            failed('failed')
            console.error(
              `couldn’t merge the latest ${redactSecrets(base)} into ${task.displayId}’s ${target.name}:`,
              redactSecrets(messageOf(error)),
            )
          }
        }
      }
    } catch (error) {
      console.error(
        `couldn’t merge the latest base branch into ${task.displayId}:`,
        redactSecrets(messageOf(error)),
      )
    }
    store.baseMerged(
      task.id,
      results.flatMap((r) =>
        r.outcome === 'merged'
          ? [{ repo: r.repo, base: r.base, from: r.from, to: r.to, commit: r.commit }]
          : [],
      ),
    )
    return results.length > 0 ? mergedBaseNote(results, manyRepos(task)) : undefined
  }

  return {
    conflict,
    adopt,
    async enteringWork(task, to, visitStart) {
      if (firstWorkEntry(to, store.listStageEntries(task.id))) return adopt(task)
      if (returnedForCheck(task.stage, to, store.listSendBacks(task.id).at(-1), visitStart))
        return merge(task)
      return undefined
    },
    note: (taskId) => notes.get(taskId),
    keepNote: (taskId, note) => {
      notes.set(taskId, note)
    },
    noteDelivered: (taskId) => {
      notes.delete(taskId)
    },
    fetchedTip: (taskId, repo) => tips.get(tipKey(taskId, repo)),
    forget(taskId) {
      for (const key of tips.keys()) if (key.startsWith(`${taskId}\n`)) tips.delete(key)
      notes.delete(taskId)
    },
  }
}
