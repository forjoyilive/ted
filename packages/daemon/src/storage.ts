import { lstat, readdir, realpath, rmdir } from 'node:fs/promises'
import path from 'node:path'
import {
  type RemoveClonesResult,
  type StorageCategoryId,
  type StorageStatus,
  type StorageSummary,
  storageCategories,
  storageKeptForMs,
  tedPaths,
  type WorktreeUse,
} from '@ted/protocol'
import type { StorageFolderChange, StorageFolderLocation } from '@ted/protocol/storage'
import { displayPath } from './backups.ts'
import type { Data } from './data.ts'
import type { DiskWatch } from './disk.ts'
import { RequestError } from './errors.ts'
import { isCloning, removeClone } from './factories.ts'
import type { StorageLocations } from './storage-locations.ts'
import { storeFileSizes } from './store/files.ts'
import type { TedStore } from './store/index.ts'

export interface Storage {
  status(options?: { refresh?: boolean }): Promise<StorageStatus>
  summary(options?: { refresh?: boolean }): Promise<StorageSummary>
  viewed(): void
  folders(): Promise<StorageFolderLocation[]>
  changeFolder(change: StorageFolderChange): Promise<void>
  restart(): void
  removeUnusedClones(only?: readonly string[]): Promise<RemoveClonesResult>
}

const largestShown = 10
const safeSegment = /^[A-Za-z0-9_.-]+$/
const walkers = 32
const freeSpaceTimeoutMs = 30_000
const answerWithinMs = 3_000
const volumeTimeoutMs = 10_000
const partialClone = /\.partial-[0-9a-f]+$/

export function createStorage(options: {
  home: string
  store: Pick<TedStore, 'listTasks' | 'listFactories'>
  disk: Pick<DiskWatch, 'check'>
  data: Pick<Data, 'summary'>
  volumeName: () => Promise<string>
  now?: () => number
  locations?: StorageLocations
  restart?: () => void
  changeFolder?: (change: StorageFolderChange) => Promise<void>
}): Storage {
  const { store, disk } = options
  const now = options.now ?? Date.now
  const paths = tedPaths(options.home)
  let volume: string | undefined
  let saved: StorageSummary | undefined
  let measuring: Promise<StorageSummary> | undefined
  let failure: string | undefined
  let viewedAt = 0
  let generation = 0

  const categoryDirs: Record<StorageCategoryId, string[]> = {
    worktrees: [paths.worktrees, paths.plans, paths.chatCode, paths.automationRuns],
    'sandbox-caches': [paths.sandbox, paths.seeds, paths.factoryCaches],
    simulators: [paths.simulators],
    clones: [paths.repos],
    'conversations-and-logs': [paths.logs, paths.runs, paths.apps],
    store: [paths.store],
    attachments: [paths.attachments, paths.phoneUploads],
    backups: [paths.backups],
    'scratch-worktrees': [paths.scratch],
  }

  async function clones(): Promise<{ repo: string; dir: string }[]> {
    const found: { repo: string; dir: string }[] = []
    for (const owner of await childDirs(paths.repos)) {
      for (const name of await childDirs(path.join(paths.repos, owner))) {
        found.push({ repo: `${owner}/${name}`, dir: path.join(paths.repos, owner, name) })
      }
    }
    return found
  }

  function usedRepos(): Set<string> {
    const used = new Set<string>()
    for (const factory of store.listFactories()) {
      used.add(factory.repo.toLowerCase())
      for (const repo of factory.repos) used.add(repo.repo.toLowerCase())
    }
    for (const task of store.listTasks()) {
      for (const repo of task.repos) if (!repo.removed) used.add(repo.repo.toLowerCase())
    }
    return used
  }

  async function unusedClones(): Promise<{ repo: string; dir: string }[]> {
    const used = usedRepos()
    return (await clones()).filter(
      ({ repo, dir }) =>
        !used.has(repo.toLowerCase()) && !partialClone.test(dir) && !isCloning(dir),
    )
  }

  async function measure(): Promise<StorageSummary> {
    const measuredAt = new Date(now()).toISOString()
    const backupLocation = options.locations?.status('backups')
    const [
      home,
      reading,
      backups,
      backupFolder,
      cacheFolder,
      storeFiles,
      names,
      removable,
      volumeName,
    ] = await Promise.all([
      realpath(paths.home).catch(() => path.resolve(paths.home)),
      disk.check(),
      (async () =>
        (await backupLocation)?.available === false ? { backups: [] } : options.data.summary())(),
      backupLocation,
      options.locations?.status('sandbox-caches'),
      storeFileSizes(paths.store),
      childDirs(paths.worktrees),
      unusedClones(),
      volume ?? lookUpVolume(),
    ])
    if (volumeName !== undefined) volume = volumeName

    const totals = new Map<string, UsageTotal>()
    const scanPath = (dir: string) => path.resolve(home, path.relative(paths.home, dir))
    const backupsDir = backupFolder?.custom ? backupFolder.path : paths.backups
    const backupScanDir = backupFolder?.custom ? backupFolder.path : scanPath(paths.backups)
    const relocated = new Map<StorageCategoryId, StorageFolderLocation>()
    if (backupFolder?.custom) relocated.set('backups', backupFolder)
    if (cacheFolder?.custom) relocated.set('sandbox-caches', cacheFolder)
    const roots = [home]
    const used = usageTotal()
    totals.set(home, used)
    const categoryLinks = new Set<string>()
    const categories = storageCategories.map(({ id, label }) => {
      const total = usageTotal(categoryLinks)
      const folder = relocated.get(id)
      if (!folder) {
        for (const dir of categoryDirs[id]) totals.set(scanPath(dir), total)
      } else if (folder.available) {
        totals.set(folder.path, total)
        roots.push(folder.path)
      }
      return { id, label, total }
    })
    const tasks = new Map(store.listTasks().map((t) => [t.displayId, t]))
    const factories = new Map(store.listFactories().map((f) => [f.id, f]))
    const worktrees = names.flatMap((name) => {
      const task = tasks.get(name)
      if (!task) return []
      const total = usageTotal()
      totals.set(scanPath(path.join(paths.worktrees, name)), total)
      return [{ task, total }]
    })
    const cloneTotals = removable.map(({ dir }) => {
      const total = usageTotal()
      totals.set(scanPath(dir), total)
      return total
    })
    const backupTotals = backups.backups.map((backup) => {
      const total = usageTotal()
      totals.set(path.join(backupScanDir, backup.name), total)
      return { backup, total }
    })
    for (const root of roots) await scanUsage(root, totals)

    const largestWorktrees: WorktreeUse[] = worktrees.map(({ task, total }) => ({
      taskId: task.id,
      displayId: task.displayId,
      title: task.title,
      factoryId: task.factoryId,
      factoryName: factories.get(task.factoryId)?.name ?? '',
      bytes: total.bytes,
    }))
    return {
      home: `${displayPath(paths.home)}${path.sep}`,
      usedBytes: used.bytes,
      freeBytes: reading?.freeBytes ?? 0,
      volume: volumeName ?? '',
      categories: categories
        .map(({ id, label, total }) => ({ id, label, bytes: total.bytes }))
        .sort((a, b) => b.bytes - a.bytes),
      largestWorktrees: largestWorktrees.sort((a, b) => b.bytes - a.bytes).slice(0, largestShown),
      removableClones: {
        count: removable.length,
        bytes: cloneTotals.reduce((bytes, total) => bytes + total.bytes, 0),
      },
      simulators: { count: 0, bytes: 0 },
      backups: backupTotals.map(({ backup, total }) => ({ ...backup, bytes: total.bytes })),
      backupsDir: `${displayPath(backupsDir)}${path.sep}`,
      storeFiles: {
        ...storeFiles,
        backupsBytes: categories.find((c) => c.id === 'backups')?.total.bytes ?? 0,
      },
      measuredAt,
    }
  }

  function remeasure(): Promise<StorageSummary> {
    if (measuring) return measuring
    const started = generation
    failure = undefined
    const run = measure()
      .then(
        (summary) => {
          if (started === generation) saved = summary
          return summary
        },
        (error: Error) => {
          if (started === generation) failure = error.message
          throw error
        },
      )
      .finally(() => {
        if (measuring === run) measuring = undefined
      })
    measuring = run
    run.catch(() => undefined)
    return run
  }

  function needsMeasuring(refresh: boolean): boolean {
    const stale = now() - viewedAt > storageKeptForMs
    viewedAt = now()
    return refresh || stale || saved === undefined
  }

  async function lookUpVolume(): Promise<string | undefined> {
    const lookup = options.volumeName().catch(() => '')
    return withDeadline(() => lookup, volumeTimeoutMs).catch(() => undefined)
  }

  async function withFreeSpace(
    kept: StorageSummary,
    ms = freeSpaceTimeoutMs,
  ): Promise<StorageSummary> {
    const reading = await withDeadline(() => disk.check(), ms)
    if (!reading) return kept
    const updated = { ...kept, freeBytes: reading.freeBytes }
    if (saved === kept) saved = updated
    return updated
  }

  return {
    restart: options.restart ?? (() => undefined),
    async folders() {
      const locations = options.locations
      if (!locations) return []
      return Promise.all([locations.status('backups'), locations.status('sandbox-caches')])
    },
    async changeFolder(change) {
      await options.changeFolder?.(change)
    },
    async status(request = {}) {
      if (needsMeasuring(request.refresh === true) && failure === undefined) void remeasure()
      const running = measuring
      if (running && !(await settlesWithin(running, answerWithinMs))) {
        return { ...(saved && { summary: saved }), measuring: true }
      }
      if (measuring) return { ...(saved && { summary: saved }), measuring: true }
      const last = saved
      const kept = last && {
        summary: await withFreeSpace(last, answerWithinMs).catch(() => last),
      }
      if (failure === undefined) return { ...kept, measuring: false }
      const message = failure
      failure = undefined
      return { ...kept, measuring: false, failure: message }
    },
    async summary(request = {}) {
      const due = needsMeasuring(request.refresh === true)
      if (due || saved === undefined) return remeasure()
      if (measuring) return measuring
      return withFreeSpace(saved)
    },
    viewed() {
      viewedAt = now()
    },
    async removeUnusedClones(only) {
      try {
        return await removeClones(only)
      } finally {
        generation++
        saved = undefined
        measuring = undefined
      }
    },
  }

  async function removeClones(only?: readonly string[]): Promise<RemoveClonesResult> {
    const root = await realpath(paths.repos).catch(() => undefined)
    if (root === undefined) return { removed: [], bytes: 0 }
    const removed: string[] = []
    let bytes = 0
    const wanted = only && new Set(only.map((repo) => repo.toLowerCase()))
    for (const { repo, dir } of await unusedClones()) {
      if (wanted && !wanted.has(repo.toLowerCase())) continue
      const [owner, name] = repo.split('/')
      if (!owner || !name || ![owner, name].every(isSafeSegment)) continue
      const real = await realpath(dir).catch(() => undefined)
      if (real !== path.join(root, owner, name)) continue
      const size = await diskUsage(dir)
      if (!(await removeClone(dir, () => !usedRepos().has(repo.toLowerCase())))) continue
      await rmdir(path.dirname(dir)).catch(() => undefined)
      removed.push(repo)
      bytes += size
    }
    return { removed, bytes }
  }
}

function isSafeSegment(segment: string): boolean {
  return safeSegment.test(segment) && segment !== '.' && segment !== '..'
}

async function childDirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries.filter((e) => e.isDirectory() && isSafeSegment(e.name)).map((e) => e.name)
}

async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, ms, false)
  })
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      late,
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function withDeadline<T>(work: () => Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new RequestError(504, 'Reading free disk space took too long. Try again.'))
    }, ms)
  })
  try {
    return await Promise.race([work(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

type UsageTotal = { bytes: number; seen: Set<string> }

function usageTotal(seen = new Set<string>()): UsageTotal {
  return { bytes: 0, seen }
}

export async function diskUsage(dir: string): Promise<number> {
  const total = usageTotal()
  await scanUsage(dir, new Map([[dir, total]]))
  return total.bytes
}

async function scanUsage(dir: string, totals: Map<string, UsageTotal>) {
  const pending: { file: string; parents: UsageTotal[] }[] = [{ file: dir, parents: [] }]

  async function visit({ file, parents }: (typeof pending)[number]) {
    const info = await lstat(file, { bigint: true }).catch(() => undefined)
    if (!info) return
    const total = totals.get(file)
    const scopes = total ? [...parents, total] : parents
    const directory = info.isDirectory()
    const key = directory || info.nlink > 1n ? `${info.dev}:${info.ino}` : undefined
    const bytes = Number(info.blocks) * 512
    const counted =
      key === undefined
        ? scopes
        : scopes.filter((scope) => {
            if (scope.seen.has(key)) return false
            scope.seen.add(key)
            return true
          })
    for (const scope of counted) scope.bytes += bytes
    if (!directory || counted.length === 0) return
    const names = await readdir(file).catch(() => [])
    for (const name of names) pending.push({ file: path.join(file, name), parents: counted })
  }

  const done = Promise.withResolvers<void>()
  let active = 0
  const pump = () => {
    while (active < walkers && pending.length > 0) {
      const next = pending.pop()
      if (!next) break
      active++
      void visit(next).finally(() => {
        active--
        pump()
      })
    }
    if (active === 0 && pending.length === 0) done.resolve()
  }
  pump()
  await done.promise
}
