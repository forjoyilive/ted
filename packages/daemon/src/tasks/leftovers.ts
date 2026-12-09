import { lstat, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { type CacheLayout, taskFoldersRoot } from '../cache-layout.ts'
import {
  type EndOptions,
  endProcessesInside,
  isInside,
  type ProcessPath,
  processPaths,
  taskFolder,
} from '../leftover-processes.ts'
import { removeInside } from './remove-files.ts'

export const taskName = /^[A-Z][A-Z0-9]{1,4}-[1-9][0-9]*$/

function taskRoots(home: string, moved: string | undefined): string[] {
  const roots = [path.join(home, 'worktrees'), taskFoldersRoot(home)]
  return moved === undefined ? roots : [...roots, moved]
}

async function movedRoot(layout: CacheLayout | undefined): Promise<string | undefined> {
  return layout?.movedCachesRoot().catch((error: Error) => {
    console.error(`couldn’t reach the moved cache drive, skipping it: ${error.message}`)
    return undefined
  })
}

async function endInRoots(
  roots: readonly string[],
  displayId: string,
  options: EndOptions,
): Promise<number> {
  if (!taskName.test(displayId)) return 0
  const folders = (await Promise.all(roots.map((root) => taskFolder(root, displayId)))).filter(
    (folder) => folder !== undefined,
  )
  const ended = await endProcessesInside(folders, options).catch((error: unknown) => {
    console.error(`couldn’t end processes left in ${displayId}’s folders:`, error)
    return 0
  })
  if (ended > 0) console.log(`ended ${ended} processes left in ${displayId}’s folders`)
  return ended
}

export async function endTaskProcesses(
  home: string,
  displayId: string,
  options: EndOptions & { layout?: CacheLayout } = {},
): Promise<number> {
  if (!taskName.test(displayId)) return 0
  const { layout, ...end } = options
  return endInRoots(taskRoots(home, await movedRoot(layout)), displayId, end)
}

export interface SweepResult {
  tasks: string[]
  processes: number
  folders: number
}

export async function sweepLeftovers(options: {
  home: string
  hold: (displayId: string, work: () => Promise<void>) => Promise<void>
  layout?: CacheLayout
  list?: () => Promise<ProcessPath[]>
  graceMs?: number
  signal?: AbortSignal
}): Promise<SweepResult> {
  const { signal } = options
  const list = options.list ?? processPaths
  const roots: { path: string; real: string }[] = []
  const names = new Set<string>()
  const moved = await movedRoot(options.layout)
  const allRoots = taskRoots(options.home, moved)
  for (const root of allRoots) {
    const entry = await lstat(root).catch(() => undefined)
    if (!entry?.isDirectory()) continue
    const real = await realpath(root).catch((error: Error) => {
      console.error(`couldn’t read ${root}, skipping it: ${error.message}`)
      return undefined
    })
    if (real === undefined) continue
    roots.push({ path: root, real })
    for (const name of await readdir(root).catch((): string[] => [])) {
      if (taskName.test(name)) names.add(name)
    }
  }
  const result: SweepResult = { tasks: [], processes: 0, folders: 0 }
  const running = await (options.list ? options.list() : processPaths(signal)).catch(
    (error: unknown) => {
      if (!signal?.aborted) console.error('couldn’t list processes left in Task folders:', error)
      return []
    },
  )
  if (signal?.aborted) return result
  const changed = new Set<string>()
  async function unchanged(root: { path: string; real: string }): Promise<boolean> {
    if (changed.has(root.path)) return false
    if (root.path === moved) {
      const now = await movedRoot(options.layout)
      if (now !== moved) {
        changed.add(root.path)
        if (now !== undefined) console.error(`${root.path} changed during the sweep, skipping it`)
        return false
      }
    }
    const entry = await lstat(root.path).catch(() => undefined)
    const same =
      entry?.isDirectory() === true &&
      (await realpath(root.path).catch(() => undefined)) === root.real
    if (!same) {
      changed.add(root.path)
      console.error(`${root.path} changed during the sweep, skipping it`)
    }
    return same
  }
  const withProcesses = new Set<string>()
  for (const { path: file } of running) {
    for (const { real } of roots) {
      if (!isInside(file, real) || file === real) continue
      const name = path.relative(real, file).split(path.sep)[0]
      if (name && taskName.test(name)) {
        names.add(name)
        withProcesses.add(name)
      }
    }
  }
  for (const name of [...names].sort()) {
    if (signal?.aborted) break
    await options.hold(name, async () => {
      result.tasks.push(name)
      if (withProcesses.has(name))
        result.processes += await endInRoots(allRoots, name, {
          list,
          ...(options.graceMs !== undefined && { graceMs: options.graceMs }),
        })
      for (const root of roots) {
        const { real } = root
        const target = path.join(real, name)
        if (!(await lstat(target).catch(() => undefined))) continue
        if (!(await unchanged(root))) continue
        await removeInside(real, name).catch((error: unknown) => {
          console.error(`couldn’t remove ${name} from ${path.basename(real)}:`, error)
        })
        if (!(await lstat(target).catch(() => undefined))) result.folders++
      }
    })
  }
  return result
}
