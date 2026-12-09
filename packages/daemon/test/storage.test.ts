import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  type Factory,
  type StorageStatus,
  type StorageSummary,
  storageKeptForMs,
  type Task,
  tedPaths,
} from '@ted/protocol'
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest'
import { excludeFromTimeMachine } from '../src/disk.ts'
import { type RunningDaemon, startDaemon } from '../src/index.ts'
import { createSandbox } from '../src/sandbox.ts'
import { createStorage, diskUsage } from '../src/storage.ts'
import { openStorageLocations } from '../src/storage-locations.ts'
import type { StoreContext } from '../src/store/context.ts'
import type { TedStore } from '../src/store/index.ts'
import {
  api,
  killRunHosts,
  makeOriginRepo,
  makeTempHome,
  stubClaudePath,
  tokenFor,
  waitUntil,
} from './helpers.ts'

expectTypeOf<StoreContext>().toHaveProperty('store')

let home: string
let cleanup: () => Promise<void>
let scratch: string
let origin: string
let daemon: RunningDaemon | undefined
let excluded: string[][]

beforeEach(async () => {
  ;({ home, cleanup } = await makeTempHome())
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-origin-'))
  origin = await makeOriginRepo(scratch)
  excluded = []
})

afterEach(async () => {
  await daemon?.stop()
  daemon = undefined
  await killRunHosts(home)
  await cleanup()
  await rm(scratch, { recursive: true, force: true })
})

async function start() {
  daemon = await startDaemon({
    home,
    version: '9.9.9',
    claudeBin: stubClaudePath,
    disk: {
      freeBytes: async () => 8.2e9,
      volumeName: async () => 'Macintosh HD',
      excludeFromBackups: async (dirs) => void excluded.push(dirs),
    },
  })
  const client = api(daemon.port, { appKey: daemon.appToken })
  const ok = async <T>(method: string, route: string, body?: unknown): Promise<T> => {
    const res = await client.call(method, route, body)
    if (res.status >= 300) throw new Error(`${method} ${route}: ${JSON.stringify(res.body)}`)
    return res.body as T
  }
  await ok<Factory>('POST', '/dev/factories', { repo: origin, key: 'NB' })
  return { ...client, ok }
}

async function measured(
  client: Pick<ReturnType<typeof api>, 'call'>,
  route: string,
): Promise<StorageSummary> {
  const read = async (from: string): Promise<StorageStatus> => {
    const res = await client.call('GET', from)
    expect(res.status).toBe(200)
    return res.body
  }
  const first = await read(route)
  const status = first.measuring
    ? await waitUntil(async () => {
        const next = await read('/storage')
        return next.measuring ? undefined : next
      }, 'the Storage measurement')
    : first
  expect(status).toMatchObject({ measuring: false, summary: expect.any(Object) })
  return status.summary as StorageSummary
}

describe('Settings → Storage', () => {
  test('shows space used by category, the largest worktrees and the backups', async () => {
    const client = await start()
    const created = await client.ok<Task>('POST', '/tasks', {
      title: JSON.stringify({ steps: [{ endTurn: true }] }),
      factory: 'NB',
    })
    await client.ok<Task>('POST', `/tasks/${created.id}/start`)
    const paths = tedPaths(home)
    await waitUntil(
      async () => (await readdir(paths.worktrees).catch((): string[] => [])).includes('NB-1'),
      'NB-1’s worktree',
    )

    await mkdir(path.join(paths.seeds, 'factory', 'seed'), { recursive: true })
    await writeFile(path.join(paths.seeds, 'factory', 'seed', 'package'), 'x'.repeat(8192))
    const storage = await measured(client, '/storage')
    expect((await measured(client, '/storage')).measuredAt).toBe(storage.measuredAt)
    await measured(client, '/storage?refresh=1')

    expect(storage.volume).toBe('Macintosh HD')
    expect(storage.freeBytes).toBe(8.2e9)
    expect(storage.home.endsWith(`${path.sep}`)).toBe(true)
    expect(storage.categories.map((c) => c.label).sort()).toEqual(
      [
        'Attachments',
        'Backups',
        'Clones',
        'Conversations and logs',
        'Sandbox caches',
        'Scratch worktrees',
        'Simulators',
        'Store',
        'Worktrees',
      ].sort(),
    )
    const bytesOf = (id: string) => storage.categories.find((c) => c.id === id)?.bytes ?? 0
    expect(bytesOf('clones')).toBeGreaterThan(0)
    expect(bytesOf('worktrees')).toBeGreaterThan(0)
    expect(bytesOf('store')).toBeGreaterThan(0)
    expect(bytesOf('sandbox-caches')).toBeGreaterThanOrEqual(8192)
    expect(storage.usedBytes).toBeGreaterThanOrEqual(bytesOf('clones') + bytesOf('store'))
    expect(storage.largestWorktrees).toMatchObject([
      { displayId: 'NB-1', taskId: created.id, factoryName: expect.any(String) },
    ])
    expect(storage.largestWorktrees[0]?.bytes).toBeGreaterThan(0)
    expect(storage.backups.map((b) => b.kind)).toEqual(['daily'])
    expect(storage.backups[0]?.bytes).toBeGreaterThan(0)
    expect(storage.storeFiles.eventLogBytes).toBeGreaterThan(0)
    expect(storage.storeFiles.stateBytes).toBeGreaterThan(0)
    expect(storage.storeFiles.backupsBytes).toBe(bytesOf('backups'))
    expect(storage.removableClones).toEqual({ count: 0, bytes: 0 })
  })

  test('Remove clones of removed Factories deletes only clones no Factory or Task uses', async () => {
    const client = await start()
    const paths = tedPaths(home)
    const stray = path.join(paths.repos, 'kriya', 'gone')
    await mkdir(stray, { recursive: true })
    await writeFile(path.join(stray, 'README.md'), 'old clone')
    const partial = path.join(paths.repos, 'kriya', 'new.partial-0a1b2c3d')
    await mkdir(partial, { recursive: true })
    const outside = path.join(scratch, 'outside')
    await mkdir(path.join(outside, 'repo'), { recursive: true })
    await writeFile(path.join(outside, 'repo', 'keep.txt'), 'not Ted’s')
    await symlink(outside, path.join(paths.repos, 'linked'))
    await mkdir(path.join(paths.repos, 'owner'), { recursive: true })
    await symlink(path.join(outside, 'repo'), path.join(paths.repos, 'owner', 'repo'))

    const before = await measured(client, '/storage')
    expect(before.removableClones.count).toBe(1)

    const result = await client.ok<{ removed: string[] }>('POST', '/storage/remove-clones')

    expect(result.removed).toEqual(['kriya/gone'])
    const left = await readdir(paths.repos)
    expect(left).toContain('linked')
    expect(left).toContain('owner')
    expect(await readdir(path.join(paths.repos, 'kriya'))).toEqual(['new.partial-0a1b2c3d'])
    expect(await readdir(path.join(paths.repos, 'owner'))).toEqual(['repo'])
    expect(await readdir(path.join(outside, 'repo'))).toEqual(['keep.txt'])
    const factory = (await client.ok<Factory[]>('GET', '/factories'))[0]
    expect(factory).toBeDefined()
    const after = await measured(client, '/storage')
    expect(after.removableClones.count).toBe(0)
    expect(after.categories.find((c) => c.id === 'clones')?.bytes).toBeGreaterThan(0)
  })

  test('keeps the measurement until the page goes unviewed for 10 minutes, Refresh or clone removal', async () => {
    let clock = Date.parse('2026-11-13T10:00:00.000Z')
    let freeBytes = 5e9
    let diskGate: Promise<void> | undefined
    const minutes = (n: number) => n * 60_000
    const store: Pick<TedStore, 'listFactories' | 'listTasks'> = {
      listFactories: () => [],
      listTasks: () => [],
    }
    const storage = createStorage({
      home,
      store: store as TedStore,
      disk: {
        check: async () => {
          await diskGate
          return { freeBytes, held: false }
        },
      } as never,
      data: { summary: async () => ({ backups: [] }) } as never,
      volumeName: async () => 'Macintosh HD',
      now: () => clock,
    })
    const measuredAt = async (refresh = false) => (await storage.summary({ refresh })).measuredAt

    const first = await measuredAt()
    clock += minutes(9)
    freeBytes = 4e9
    const kept = await storage.summary()
    expect(kept.measuredAt).toBe(first)
    expect(kept.freeBytes).toBe(4e9)

    clock += minutes(9)
    expect(await measuredAt()).toBe(first)
    storage.viewed()
    clock += storageKeptForMs
    expect(await measuredAt()).toBe(first)

    clock += storageKeptForMs + 1
    const second = await measuredAt()
    expect(second).not.toBe(first)

    clock += minutes(1)
    const third = await measuredAt(true)
    expect(third).not.toBe(second)

    clock += minutes(1)
    await storage.removeUnusedClones()
    const fourth = await measuredAt()
    expect(fourth).not.toBe(third)

    const opened = Promise.withResolvers<void>()
    diskGate = opened.promise
    const during = storage.summary()
    await storage.removeUnusedClones()
    opened.resolve()
    expect(await during).toMatchObject({ measuredAt: fourth, categories: expect.any(Array) })
  })

  test.each(['physical', 'symlinked'])(
    'counts allocated space once and skips symlinks inside a %s Ted home',
    async (kind) => {
      const storageHome = path.join(scratch, 'storage')
      const paths = tedPaths(storageHome)
      await mkdir(paths.attachments, { recursive: true })
      await mkdir(paths.phoneUploads)
      const file = path.join(paths.attachments, 'one')
      const hardlink = path.join(paths.phoneUploads, 'two')
      const symlinkPath = path.join(paths.attachments, 'outside')
      const outsideFile = path.join(scratch, 'outside')
      await writeFile(file, Buffer.alloc(8192, 1))
      await writeFile(outsideFile, Buffer.alloc(32768, 1))
      await link(file, hardlink)
      await symlink(outsideFile, symlinkPath)

      const alias = path.join(scratch, 'storage-link')
      if (kind === 'symlinked') await symlink(storageHome, alias)
      const configuredHome = kind === 'symlinked' ? alias : storageHome
      const storage = createStorage({
        home: configuredHome,
        store: { listTasks: () => [], listFactories: () => [] },
        disk: { check: async () => undefined },
        data: { summary: async () => ({ backups: [], activeRuns: 0 }) },
        volumeName: async () => '',
      })
      const summary = await storage.summary()
      expect(summary.home.endsWith(path.basename(configuredHome) + path.sep)).toBe(true)
      const blocks = async (entry: string) => (await lstat(entry)).blocks
      const expected = (
        await Promise.all([paths.attachments, paths.phoneUploads, file, symlinkPath].map(blocks))
      ).reduce((sum, count) => sum + count, 0)
      expect(summary.categories.find((category) => category.id === 'attachments')?.bytes).toBe(
        expected * 512,
      )
      expect(summary.usedBytes).toBe((expected + (await blocks(storageHome))) * 512)
    },
  )

  test('keeps measuring past 30 seconds, answers at once while it runs and saves the result', async () => {
    const slow = Promise.withResolvers<void>()
    const backups = vi.fn(async () => {
      await slow.promise
      return { backups: [], activeRuns: 0 }
    })
    const storage = createStorage({
      home,
      store: { listTasks: () => [], listFactories: () => [] },
      disk: { check: async () => undefined },
      data: { summary: backups },
      volumeName: async () => 'Macintosh HD',
    })

    vi.useFakeTimers()
    try {
      const opened = storage.status()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(await opened).toEqual({ measuring: true })
      const again = storage.status({ refresh: true })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await again).toEqual({ measuring: true })
      expect(backups).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }

    slow.resolve()
    await storage.summary()
    const done = await storage.status()
    expect(done).toMatchObject({ measuring: false, summary: { volume: 'Macintosh HD' } })
    expect(backups).toHaveBeenCalledTimes(1)
  })

  test('shows the saved result at once while a stale one is measured again', async () => {
    let clock = Date.parse('2026-11-13T10:00:00.000Z')
    const slow = Promise.withResolvers<void>()
    let gate: Promise<void> | undefined
    const storage = createStorage({
      home,
      store: { listTasks: () => [], listFactories: () => [] },
      disk: { check: async () => undefined },
      data: {
        summary: async () => {
          await gate
          return { backups: [], activeRuns: 0 }
        },
      },
      volumeName: async () => 'Macintosh HD',
      now: () => clock,
    })
    await storage.summary()
    const first = await storage.status()
    expect(first).toMatchObject({ measuring: false, summary: { measuredAt: expect.any(String) } })

    clock += storageKeptForMs + 1
    gate = slow.promise
    vi.useFakeTimers()
    try {
      const stale = storage.status()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(await stale).toEqual({ measuring: true, summary: first.summary })
    } finally {
      vi.useRealTimers()
    }

    clock += 60_000
    slow.resolve()
    await storage.summary()
    const fresh = await storage.status()
    expect(fresh.measuring).toBe(false)
    expect(fresh.summary?.measuredAt).not.toBe(first.summary?.measuredAt)
  })

  test('measures without the volume name when its lookup stalls, and looks it up again next time', async () => {
    const volumeName = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(new Promise<string>(() => undefined))
      .mockResolvedValue('Macintosh HD')
    const storage = createStorage({
      home,
      store: { listTasks: () => [], listFactories: () => [] },
      disk: { check: async () => undefined },
      data: { summary: async () => ({ backups: [], activeRuns: 0 }) },
      volumeName,
    })

    vi.useFakeTimers()
    let first: Promise<StorageSummary>
    try {
      first = storage.summary()
      await vi.advanceTimersByTimeAsync(10_000)
    } finally {
      vi.useRealTimers()
    }
    expect(await first).toMatchObject({ volume: '', categories: expect.any(Array) })
    expect(await storage.summary({ refresh: true })).toMatchObject({ volume: 'Macintosh HD' })
    expect(volumeName).toHaveBeenCalledTimes(2)
  })

  test('answers with the saved summary when the free-space reading stalls', async () => {
    let stalled = false
    const storage = createStorage({
      home,
      store: { listTasks: () => [], listFactories: () => [] },
      disk: {
        check: () =>
          stalled ? new Promise(() => undefined) : Promise.resolve({ freeBytes: 5e9, held: false }),
      },
      data: { summary: async () => ({ backups: [], activeRuns: 0 }) },
      volumeName: async () => 'Macintosh HD',
    })
    await storage.summary()
    stalled = true

    vi.useFakeTimers()
    try {
      const answer = storage.status()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(await answer).toMatchObject({ measuring: false, summary: { freeBytes: 5e9 } })
    } finally {
      vi.useRealTimers()
    }
  })

  test('keeps the latest free-space reading when a later reading stalls', async () => {
    let reading: Promise<{ freeBytes: number; held: boolean }> = Promise.resolve({
      freeBytes: 50e9,
      held: false,
    })
    const storage = createStorage({
      home,
      store: { listTasks: () => [], listFactories: () => [] },
      disk: { check: () => reading },
      data: { summary: async () => ({ backups: [], activeRuns: 0 }) },
      volumeName: async () => 'Macintosh HD',
    })
    await storage.summary()
    reading = Promise.resolve({ freeBytes: 40e9, held: false })
    expect(await storage.status()).toMatchObject({ summary: { freeBytes: 40e9 } })
    reading = new Promise(() => undefined)

    vi.useFakeTimers()
    try {
      const answer = storage.status()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(await answer).toMatchObject({ measuring: false, summary: { freeBytes: 40e9 } })
    } finally {
      vi.useRealTimers()
    }
  })

  test('reports a failed measurement once and measures again on the next open', async () => {
    const backups = vi
      .fn<() => Promise<{ backups: never[]; activeRuns: number }>>()
      .mockRejectedValueOnce(new Error('Backups unreadable'))
      .mockResolvedValue({ backups: [], activeRuns: 0 })
    const storage = createStorage({
      home,
      store: { listTasks: () => [], listFactories: () => [] },
      disk: { check: async () => undefined },
      data: { summary: backups },
      volumeName: async () => 'Macintosh HD',
    })
    await expect(storage.summary()).rejects.toThrow('Backups unreadable')
    expect(await storage.status()).toEqual({ measuring: false, failure: 'Backups unreadable' })
    await storage.summary()
    expect(await storage.status()).toMatchObject({
      measuring: false,
      summary: { volume: 'Macintosh HD' },
    })
    expect(backups).toHaveBeenCalledTimes(2)
  })

  test('worktrees, clones, devices, scratch worktrees and Automation checkouts are kept out of Time Machine', async () => {
    await start()
    const paths = tedPaths(home)
    await waitUntil(() => excluded.length > 0 || undefined, 'the Time Machine exclusion')
    expect(excluded).toEqual([
      [
        paths.worktrees,
        paths.repos,
        paths.simulators,
        paths.emulators,
        paths.scratch,
        paths.plans,
        paths.chatCode,
        paths.automationRuns,
      ],
    ])
  })

  test('the exclusion runs tmutil addexclusion on macOS only', async () => {
    const calls: [string, string[]][] = []
    const record = async (file: string, args: string[]) => void calls.push([file, args])
    await excludeFromTimeMachine(['/a', '/b'], 'darwin', record)
    await excludeFromTimeMachine(['/a'], 'linux', record)
    await excludeFromTimeMachine([], 'darwin', record)
    expect(calls).toEqual([['tmutil', ['addexclusion', '/a', '/b']]])
  })
})

describe('Changing storage folders', { timeout: 90_000 }, () => {
  async function restart() {
    await daemon?.stop()
    daemon = await startDaemon({ home, version: '9.9.9', claudeBin: stubClaudePath })
    return api(daemon.port, { appKey: daemon.appToken })
  }

  test('moves existing backups, uses the new drive for restore, and moves back', async () => {
    let client = await restart()
    const paths = tedPaths(home)
    const old = await readdir(paths.backups)
    const daily = old.find((name) => name.startsWith('daily-'))
    expect(daily).toBeDefined()
    if (!daily) throw new Error('Ted did not create a daily backup')

    const unauthenticated = api(daemon?.port ?? 0, await tokenFor(home))
    expect(
      (
        await unauthenticated.call('POST', '/storage/folders', {
          kind: 'backups',
          parent: scratch,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await client.call('POST', '/storage/folders', {
          kind: 'backups',
          parent: scratch,
        })
      ).status,
    ).toBe(200)

    client = await restart()
    const external = path.join(await realpath(scratch), 'Ted Backups')
    const backups = path.join(external, 'Backups')
    expect(await readdir(backups)).toContain(daily)
    await expect(lstat(paths.backups)).rejects.toHaveProperty('code', 'ENOENT')
    expect((await client.call('GET', '/storage/folders')).body).toContainEqual(
      expect.objectContaining({ kind: 'backups', path: backups, available: true }),
    )
    const backupBytes = await diskUsage(path.join(backups, daily))
    const backupsBytes = await diskUsage(backups)
    expect(backupBytes).toBeGreaterThan(0)
    const refreshed = await measured(client, '/storage?refresh=1')
    expect(refreshed).toMatchObject({
      backups: expect.arrayContaining([
        expect.objectContaining({ name: daily, bytes: backupBytes }),
      ]),
      categories: expect.arrayContaining([
        expect.objectContaining({ id: 'backups', bytes: backupsBytes }),
      ]),
      storeFiles: { backupsBytes },
    })

    const unplugged = path.join(scratch, 'disconnected')
    await rename(external, unplugged)
    expect((await client.call('GET', '/storage/folders')).body).toContainEqual(
      expect.objectContaining({ kind: 'backups', available: false }),
    )
    expect((await client.call('POST', '/backups/restore', { name: daily })).status).toBe(409)
    const disconnected = await measured(client, '/storage?refresh=1')
    expect(disconnected).toMatchObject({
      backups: [],
      categories: expect.arrayContaining([expect.objectContaining({ id: 'backups', bytes: 0 })]),
      storeFiles: { backupsBytes: 0 },
    })
    await rename(unplugged, external)

    expect((await client.call('POST', '/backups/restore', { name: daily })).status).toBe(200)
    expect((await readdir(backups)).some((name) => name.startsWith('before-restore-'))).toBe(true)
    expect(
      (
        await client.call('POST', '/storage/folders', {
          kind: 'backups',
          parent: null,
        })
      ).status,
    ).toBe(200)
    await restart()
    expect(await readdir(paths.backups)).toContain(daily)
    await expect(lstat(external)).rejects.toHaveProperty('code', 'ENOENT')
  })

  test('keeps the source when a backup cannot be copied', async () => {
    let client = await restart()
    const paths = tedPaths(home)
    await mkdir(path.join(paths.backups, 'extra'))
    await symlink(scratch, path.join(paths.backups, 'extra', 'link'))
    expect(
      (
        await client.call('POST', '/storage/folders', {
          kind: 'backups',
          parent: scratch,
        })
      ).status,
    ).toBe(200)
    client = await restart()
    expect(await readdir(paths.backups)).toContain('extra')
    expect((await client.call('GET', '/storage/folders')).body).toContainEqual(
      expect.objectContaining({ kind: 'backups', custom: false, problem: expect.any(String) }),
    )

    await rm(path.join(paths.backups, 'extra', 'link'))
    expect(
      (
        await client.call('POST', '/storage/folders', {
          kind: 'backups',
          parent: scratch,
        })
      ).status,
    ).toBe(200)
    await restart()
    await expect(lstat(paths.backups)).rejects.toHaveProperty('code', 'ENOENT')
  })

  test('rebuilds Task caches at the new path and keeps Run files locally', async () => {
    let client = await restart()
    const paths = tedPaths(home)
    const task = path.join(paths.sandbox, 'NB-1')
    const cache = path.join(task, 'cache')
    const files = path.join(task, 'files')
    await mkdir(cache, { recursive: true })
    await mkdir(files)
    await mkdir(paths.seeds)
    await writeFile(path.join(cache, 'disposable'), 'cache')
    await writeFile(path.join(files, 'keep'), 'shared with the user')
    expect(
      (
        await client.call('POST', '/storage/folders', {
          kind: 'sandbox-caches',
          parent: scratch,
        })
      ).status,
    ).toBe(200)

    client = await restart()
    await expect(lstat(cache)).rejects.toHaveProperty('code', 'ENOENT')
    await expect(lstat(paths.seeds)).rejects.toHaveProperty('code', 'ENOENT')
    expect(await readFile(path.join(files, 'keep'), 'utf8')).toBe('shared with the user')
    const locations = await openStorageLocations(home, { apply: false })
    const sandbox = createSandbox({ tedHome: home, storageLocations: locations, env: () => ({}) })
    const external = path.join(await realpath(scratch), 'Ted Sandbox Caches')
    const movedCache = path.join(external, 'tasks', 'NB-1', 'cache')
    const env = await sandbox.buildCaches(movedCache)
    expect(env.GRADLE_USER_HOME).toBe(path.join(external, 'tasks', 'NB-1', 'cache', 'gradle'))
    const gradle = path.join(external, 'tasks', 'NB-1', 'cache', 'gradle')
    expect((await lstat(gradle)).isDirectory()).toBe(true)
    await measured(client, '/storage')
    await writeFile(path.join(gradle, 'package'), Buffer.alloc(8192, 1))
    const bytes = await diskUsage(external)
    const refreshed = await measured(client, '/storage?refresh=1')
    expect(refreshed).toMatchObject({
      categories: expect.arrayContaining([
        expect.objectContaining({ id: 'sandbox-caches', bytes }),
      ]),
    })

    const marker = path.join(external, '.ted-storage-owner')
    await rename(marker, path.join(scratch, 'disconnected'))
    await expect(sandbox.buildCaches(movedCache)).rejects.toThrow('Reconnect the drive')
    expect((await client.call('GET', '/storage/folders')).body).toContainEqual(
      expect.objectContaining({ kind: 'sandbox-caches', available: false }),
    )
    const disconnected = await measured(client, '/storage?refresh=1')
    expect(disconnected).toMatchObject({
      categories: expect.arrayContaining([
        expect.objectContaining({ id: 'sandbox-caches', bytes: 0 }),
      ]),
    })
    await expect(lstat(cache)).rejects.toHaveProperty('code', 'ENOENT')

    await daemon?.stop()
    daemon = undefined
    await rename(path.join(scratch, 'disconnected'), marker)
    const storage = createStorage({
      home,
      locations,
      store: { listTasks: () => [], listFactories: () => [] },
      disk: { check: async () => undefined },
      data: { summary: async () => ({ backups: [], activeRuns: 0 }) },
      volumeName: async () => '',
    })
    expect((await storage.summary()).usedBytes).toBe(await diskUsage(await realpath(home)))
  })
})
