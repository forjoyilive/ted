import { lstat, mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { tedPaths } from '@ted/protocol'
import type { Banners } from './banners.ts'
import { type CacheLocations, createCacheLayout, taskFoldersRoot } from './cache-layout.ts'
import { RequestError } from './errors.ts'
import { clonePath, ensureClone } from './factories.ts'
import * as git from './git.ts'
import { type EndOptions, endProcessesInside, isInside, taskFolder } from './leftover-processes.ts'
import { redactSecrets } from './redact.ts'
import type { StoredFactory, TedStore } from './store/index.ts'
import { removeInside } from './tasks/remove-files.ts'
import type { FactoryRepoEntry } from './tasks/repos.ts'
import { copyFiles } from './tasks/worktree.ts'

export interface CopiedRepo {
  entry: FactoryRepoEntry
  clone: string
  worktree: string
}

export interface CopyOptions {
  folder: string
  factory: StoredFactory
  entries: readonly FactoryRepoEntry[]
  branch: 'base' | 'default'
  commit?: string
  clone: 'existing' | { ensure: Banners }
  fetch: 'all' | 'non-primary' | 'none'
  copyFiles: 'required' | 'ignore-errors'
}

export async function makeCopy(
  deps: { reposDir: string; store: Pick<TedStore, 'localFolder'> },
  options: CopyOptions,
): Promise<CopiedRepo[]> {
  const made: CopiedRepo[] = []
  try {
    for (const entry of options.entries) {
      const clone = await cloneOf(deps.reposDir, options, entry)
      if (options.fetch === 'all') await git.fetch(clone)
      if (options.fetch === 'non-primary' && !entry.primary) {
        await git.fetch(clone).catch(() => undefined)
      }
      const worktree = path.join(options.folder, entry.name)
      await git.addScratchWorktree(clone, worktree, await startOf(clone, options, entry))
      made.push({ entry, clone, worktree })
      const copying = copyFiles(deps.store.localFolder(entry.repo), worktree, entry.copy)
      await (options.copyFiles === 'required' ? copying : copying.catch(() => undefined))
    }
  } catch (error) {
    await removeWorktrees(made)
    throw error
  }
  return made
}

function cloneOf(
  reposDir: string,
  options: CopyOptions,
  entry: FactoryRepoEntry,
): Promise<string> | string {
  if (options.clone === 'existing') return clonePath(reposDir, entry)
  const factory = entry.primary
    ? options.factory
    : { ...options.factory, repo: entry.repo, cloneUrl: entry.cloneUrl }
  return ensureClone({ banners: options.clone.ensure, reposDir }, factory)
}

async function startOf(
  clone: string,
  options: CopyOptions,
  entry: FactoryRepoEntry,
): Promise<string> {
  const base =
    (options.branch === 'base' ? entry.baseBranch : undefined) ?? (await git.defaultBranch(clone))
  return entry.primary && options.commit !== undefined ? options.commit : `origin/${base}`
}

async function removeWorktrees(
  made: readonly { clone: string; worktree: string }[],
): Promise<void> {
  for (const { clone, worktree } of made) {
    await git.removeWorktree(clone, worktree).catch(() => undefined)
  }
}

export async function freshFolder(root: string, name: string): Promise<string> {
  await removeInside(root, name)
  const folder = path.join(root, name)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  return folder
}

export type Owner =
  | { kind: 'task'; displayId: string }
  | { kind: 'chat'; folder: string }
  | { kind: 'run'; runId: string }
  | { kind: 'automation'; automationId: string }
  | { kind: 'copy'; root: string; name: string }

export interface MadeWorktree {
  clone: string
  worktree: string
}

export interface OwnerRoots {
  local: string[]
  moved: string | undefined
}

export interface OwnerFiles {
  remove(
    owner: Owner,
    worktrees?: readonly MadeWorktree[],
    options?: { processes?: EndOptions },
  ): Promise<void>
  endProcesses(owner: Owner, options?: EndOptions): Promise<number>
  roots(): Promise<OwnerRoots>
  movedRoot(): Promise<string | undefined>
}

interface Place {
  root: string
  name: string
}

interface Places {
  label: string
  code: Place | undefined
  caches: Place[]
  unreachable: string | undefined
}

export function createOwnerFiles(home: string, locations?: CacheLocations): OwnerFiles {
  const layout = createCacheLayout(home, locations)
  const paths = tedPaths(home)
  const sandboxRoot = taskFoldersRoot(home)

  async function places(owner: Owner): Promise<Places> {
    const kind = cachesOf(owner)
    const code = codeOf(owner)
    if (!kind) return { label: code?.name ?? '', code, caches: [], unreachable: undefined }
    const caches: Place[] = [{ root: sandboxRoot, name: kind.name }]
    let unreachable: string | undefined
    if (kind.moved) {
      const moved = await layout.movedCachesRoot().catch((error: Error) => {
        unreachable = error.message
        return undefined
      })
      if (moved !== undefined) caches.push({ root: moved, name: kind.name })
    }
    return { label: kind.label, code, caches, unreachable }
  }

  function codeOf(owner: Owner): Place | undefined {
    switch (owner.kind) {
      case 'task':
        return { root: paths.worktrees, name: owner.displayId }
      case 'chat':
        return { root: path.dirname(owner.folder), name: path.basename(owner.folder) }
      case 'run':
        return { root: paths.automationRuns, name: owner.runId }
      case 'automation':
        return undefined
      case 'copy':
        return { root: owner.root, name: owner.name }
    }
  }

  function cachesOf(owner: Owner): { name: string; label: string; moved: boolean } | undefined {
    switch (owner.kind) {
      case 'task':
        return { name: owner.displayId, label: owner.displayId, moved: true }
      case 'chat': {
        const name = `chat-${path.basename(owner.folder)}`
        return { name, label: name, moved: true }
      }
      case 'run':
        return { name: owner.runId, label: `Run ${owner.runId}`, moved: false }
      case 'automation':
        return {
          name: `automation-${owner.automationId}`,
          label: `Automation ${owner.automationId}`,
          moved: true,
        }
      case 'copy':
        return undefined
    }
  }

  async function endIn(
    found: Places,
    options: EndOptions | undefined,
    onlyPresent: boolean,
  ): Promise<number> {
    const folders: string[] = []
    for (const place of [...(found.code ? [found.code] : []), ...found.caches]) {
      const folder = await taskFolder(place.root, place.name)
      if (folder === undefined) continue
      if (onlyPresent && !(await lstat(folder).catch(() => undefined))) continue
      folders.push(folder)
    }
    if (folders.length === 0) return 0
    return endProcessesInside(folders, options)
  }

  async function movedRoot(): Promise<string | undefined> {
    return layout.movedCachesRoot().catch((error: Error) => {
      console.error(
        redactSecrets(`couldn’t reach the moved cache drive, skipping it: ${error.message}`),
      )
      return undefined
    })
  }

  return {
    async remove(owner, worktrees = [], options = {}) {
      const found = await places(owner)
      const all = [...(found.code ? [found.code] : []), ...found.caches]
      for (const place of all) await requirePlainRoot(place.root)
      const failed = (folder: string, error: Error): void => {
        if (owner.kind === 'task') throw error
        console.error(redactSecrets(`couldn’t remove ${folder}: ${String(error)}`))
      }
      await endIn(found, options.processes, owner.kind !== 'task').catch((error) =>
        console.error(
          redactSecrets(`couldn’t end the processes left in ${found.label}: ${String(error)}`),
        ),
      )
      if (found.code) await removeCode(found.code, worktrees, failed)
      for (const place of found.caches) {
        await removeInside(place.root, place.name).catch((error) =>
          failed(path.join(place.root, place.name), error),
        )
      }
      if (found.unreachable !== undefined)
        throw new Error(
          `couldn’t reach the moved cache drive, so the caches of ${found.label} stay there: ${found.unreachable}`,
        )
    },
    async endProcesses(owner, options) {
      const found = await places(owner)
      if (found.unreachable !== undefined)
        console.error(
          redactSecrets(`couldn’t reach the moved cache drive, skipping it: ${found.unreachable}`),
        )
      return endIn(found, options, false)
    },
    async roots() {
      const moved = await movedRoot()
      return { local: [paths.worktrees, sandboxRoot], moved }
    },
    movedRoot,
  }
}

async function requirePlainRoot(root: string): Promise<void> {
  const entry = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (entry && !entry.isDirectory()) throw new RequestError(409, `${root} isn’t a plain folder`)
}

async function removeCode(
  code: Place,
  worktrees: readonly MadeWorktree[],
  failed: (folder: string, error: Error) => void,
): Promise<void> {
  const folder = path.join(code.root, code.name)
  const inside = worktrees.filter(({ worktree }) => isInside(worktree, folder))
  const stat = await lstat(folder).catch(() => undefined)
  if (!stat) {
    await removeWorktrees(inside)
    return
  }
  const parent = await realpath(code.root).catch(() => undefined)
  const real = await realpath(folder).catch(() => undefined)
  if (!stat.isDirectory() || !parent || real !== path.join(parent, code.name)) {
    console.error(redactSecrets(`not removing ${folder}: it isn’t a plain folder`))
    return
  }
  await removeWorktrees(inside)
  await removeInside(code.root, code.name).catch((error) => failed(folder, error))
}
