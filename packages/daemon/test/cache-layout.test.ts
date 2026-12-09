import path from 'node:path'
import { expect, test } from 'vitest'
import {
  type CacheLocations,
  createCacheLayout,
  homeSeedsRoot,
  taskFolder,
  taskFoldersRoot,
} from '../src/cache-layout.ts'
import { RequestError } from '../src/errors.ts'

const home = path.join(path.sep, 'ted')
const drive = path.join(path.sep, 'Volumes', 'Fast', 'Ted Sandbox Caches')

function movedTo(folder: string, connected = true): CacheLocations & { checks: number } {
  const fake = {
    checks: 0,
    configured: (kind: 'backups' | 'sandbox-caches') =>
      kind === 'sandbox-caches' ? folder : undefined,
    async requireAvailable(kind: 'backups' | 'sandbox-caches') {
      if (kind !== 'sandbox-caches') return
      fake.checks++
      if (!connected)
        throw new RequestError(
          409,
          'Storage folder unavailable. Reconnect the drive and try again.',
        )
    },
  }
  return fake
}

test('by default, Task folders, caches and seeds live in TED_HOME', async () => {
  const layout = createCacheLayout(home)
  expect(taskFoldersRoot(home)).toBe('/ted/sandbox')
  expect(taskFolder(home, 'NB-1')).toBe('/ted/sandbox/NB-1')
  expect(homeSeedsRoot(home)).toBe('/ted/seeds')
  expect(await layout.cachesRoot()).toBe('/ted/sandbox')
  expect(await layout.movedCachesRoot()).toBeUndefined()
  expect(await layout.cache('NB-1')).toBe('/ted/sandbox/NB-1/cache')
  expect(await layout.cache('chat-c1')).toBe('/ted/sandbox/chat-c1/cache')
  expect(await layout.seedsRoot()).toBe('/ted/seeds')
  expect(await layout.movedRootOf('/ted/sandbox/NB-1/cache')).toBeUndefined()
})

test('moved caches and seeds live on the drive, and each path checks the drive first', async () => {
  const locations = movedTo(drive)
  const layout = createCacheLayout(home, locations)
  const tasks = path.join(drive, 'tasks')
  expect(await layout.cachesRoot()).toBe(tasks)
  expect(await layout.movedCachesRoot()).toBe(tasks)
  expect(await layout.cache('NB-1')).toBe(path.join(tasks, 'NB-1', 'cache'))
  expect(await layout.seedsRoot()).toBe(path.join(drive, 'seeds'))
  expect(await layout.movedRootOf(path.join(tasks, 'NB-1', 'cache'))).toBe(drive)
  expect(locations.checks).toBe(5)
  expect(taskFolder(home, 'NB-1')).toBe('/ted/sandbox/NB-1')
  expect(homeSeedsRoot(home)).toBe('/ted/seeds')
})

test('a disconnected drive refuses every moved path', async () => {
  const layout = createCacheLayout(home, movedTo(drive, false))
  for (const lookup of [
    () => layout.cachesRoot(),
    () => layout.movedCachesRoot(),
    () => layout.cache('NB-1'),
    () => layout.seedsRoot(),
    () => layout.movedRootOf(path.join(drive, 'tasks', 'NB-1', 'cache')),
  ])
    await expect(lookup()).rejects.toThrow('Reconnect the drive')
  expect(await layout.movedRootOf('/ted/factories/f1/sandbox/cache')).toBeUndefined()
  expect(await layout.movedRootOf('/ted/runs/r1/cache')).toBeUndefined()
})

test('a name that isn’t a Task ID or sandbox name is refused', async () => {
  const layout = createCacheLayout(home, movedTo(drive))
  for (const name of ['', '..', '../NB-1', 'NB-1/cache', 'NB 1', '/etc']) {
    await expect(layout.cache(name)).rejects.toThrow('isn’t a cache name')
    expect(() => taskFolder(home, name)).toThrow('isn’t a cache name')
  }
})

test('while caches are moved, the sandbox gets only a cache folder on the drive', async () => {
  const layout = createCacheLayout(home, movedTo(drive))
  await expect(layout.movedRootOf('/ted/sandbox/NB-1/cache')).rejects.toThrow(
    'caches are on another drive',
  )
  await expect(layout.movedRootOf(path.join(drive, 'seeds', 'NB', 'seed'))).rejects.toThrow(
    'isn’t a cache folder',
  )
  await expect(layout.movedRootOf(path.join(drive, 'tasks', 'NB-1'))).rejects.toThrow(
    'isn’t a cache folder',
  )
  expect(await layout.movedRootOf('/ted/factories/f1/sandbox/cache')).toBeUndefined()
})
