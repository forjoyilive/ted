import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, rename } from 'node:fs/promises'
import path from 'node:path'
import {
  type ProcessPath,
  processesInside,
  processPaths,
  taskFolder,
} from '../leftover-processes.ts'
import { taskName } from './leftovers.ts'
import { plain } from './local-lifecycle.ts'
import { removeInside } from './remove-files.ts'

const dayMs = 24 * 60 * 60 * 1000
const gradleVersion = /^[0-9]+(\.[0-9]+)+(-[A-Za-z0-9.-]+)?$/
const gradleBuildCache = /^build-cache-[0-9]+$/
const trashName = /^trimmed-[0-9a-f]{12}$/

export interface CacheTrim {
  trim(): Promise<string[]>
  close(): Promise<void>
}

export type CacheActivity = 'busy' | { at: number }

export function createCacheTrim(options: {
  root: () => Promise<string>
  days: () => number | null
  activity: (displayId: string) => Promise<CacheActivity>
  worktreesDir: string
  list?: () => Promise<ProcessPath[]>
  now?: () => Date
}): CacheTrim {
  let running: Promise<string[]> | undefined
  let closed = false

  async function idle(
    root: string,
    displayId: string,
    days: number,
    processes: () => Promise<ProcessPath[]>,
  ): Promise<boolean> {
    const activity = await options.activity(displayId)
    if (activity === 'busy') return false
    if ((options.now?.() ?? new Date()).getTime() - activity.at <= days * dayMs) return false
    const folders = (
      await Promise.all([taskFolder(root, displayId), taskFolder(options.worktreesDir, displayId)])
    ).filter((folder) => folder !== undefined)
    return (await processesInside(folders, processes)).length === 0
  }

  async function trimAll(): Promise<string[]> {
    const days = options.days()
    if (days === null) return []
    const root = await options.root()
    const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const name of names.filter((n) => trashName.test(n))) await removeInside(root, name)
    let listed: Promise<ProcessPath[]> | undefined
    const processes = () => {
      listed ??= (options.list ?? processPaths)()
      return listed
    }
    const trimmed: string[] = []
    for (const displayId of names.filter((name) => taskName.test(name)).sort()) {
      if (closed) break
      try {
        const cache = path.join(root, displayId, 'cache')
        if ((await buildOutput(root, cache)).length === 0) continue
        if (!(await idle(root, displayId, days, processes))) continue
        if (await moveOut(root, await buildOutput(root, cache))) trimmed.push(displayId)
      } catch (error) {
        console.error(`couldn’t trim ${displayId}’s cache:`, error)
      }
    }
    return trimmed
  }

  return {
    trim() {
      if (closed) return Promise.resolve([])
      running ??= trimAll().finally(() => {
        running = undefined
      })
      return running
    },
    async close() {
      closed = true
      await running?.catch(() => undefined)
    },
  }
}

// Each folder moves out of the sandbox-writable cache in one rename before anything is
// deleted, and only if it is still the folder that was checked, so a link swapped in
// meanwhile can't redirect the delete.
async function moveOut(root: string, targets: [string, string][]): Promise<boolean> {
  if (targets.length === 0) return false
  const trash = `trimmed-${randomBytes(6).toString('hex')}`
  await mkdir(path.join(root, trash), { mode: 0o700 })
  let moved = false
  try {
    for (const [index, [parent, name]] of targets.entries()) {
      const from = path.join(parent, name)
      const checked = await plain(root, from).then(
        () => lstat(from),
        () => undefined,
      )
      if (!checked) continue
      const to = path.join(root, trash, String(index))
      await rename(from, to)
      const arrived = await lstat(to)
      if (arrived.ino !== checked.ino || arrived.dev !== checked.dev) {
        const aside = path.join(root, `untrimmed-${randomBytes(6).toString('hex')}`)
        await rename(to, aside)
        console.error(
          `didn’t trim ${from}: it changed while Ted checked it, so Ted moved what it found to ${aside}`,
        )
        continue
      }
      moved = true
    }
  } finally {
    await removeInside(root, trash)
  }
  return moved
}

async function buildOutput(root: string, cache: string): Promise<[string, string][]> {
  const gradleCaches = path.join(cache, 'gradle', 'caches')
  const gradleNames = await plain(root, gradleCaches).then(
    () => readdir(gradleCaches),
    (): string[] => [],
  )
  const candidates: [string, string][] = [
    [path.join(cache, 'xcode'), 'DerivedData'],
    [path.join(cache, 'xcode'), 'ModuleCache'],
    [path.join(cache, 'gradle'), 'daemon'],
    ...gradleNames
      .filter((name) => gradleVersion.test(name) || gradleBuildCache.test(name))
      .map((name): [string, string] => [gradleCaches, name]),
  ]
  const found: [string, string][] = []
  for (const [parent, name] of candidates) {
    const isPlain = await plain(root, path.join(parent, name)).then(
      () => true,
      () => false,
    )
    if (isPlain) found.push([parent, name])
  }
  return found
}
