import path from 'node:path'
import type { StorageLocations } from './storage-locations.ts'

export const movedTasksFolder = 'tasks'
export const movedSeedsFolder = 'seeds'

const safeName = /^[a-zA-Z0-9_-]+$/

export class CacheLayoutError extends Error {}

function checkedName(name: string): string {
  if (!safeName.test(name)) throw new CacheLayoutError(`${JSON.stringify(name)} isn’t a cache name`)
  return name
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

export function taskFoldersRoot(home: string): string {
  return path.join(home, 'sandbox')
}

export function taskFolder(home: string, name: string): string {
  return path.join(taskFoldersRoot(home), checkedName(name))
}

export function homeSeedsRoot(home: string): string {
  return path.join(home, 'seeds')
}

export interface CachePlaces {
  base: string
  cachesRoot: string
  seedsRoot: string
}

export function cachePlaces(home: string, drive: string | undefined): CachePlaces {
  return drive === undefined
    ? { base: home, cachesRoot: taskFoldersRoot(home), seedsRoot: homeSeedsRoot(home) }
    : {
        base: drive,
        cachesRoot: path.join(drive, movedTasksFolder),
        seedsRoot: path.join(drive, movedSeedsFolder),
      }
}

export type CacheLocations = Pick<StorageLocations, 'configured' | 'requireAvailable'>

export interface CacheLayout {
  cachesRoot(): Promise<string>
  movedCachesRoot(): Promise<string | undefined>
  cache(name: string): Promise<string>
  seedsRoot(): Promise<string>
  movedRootOf(dir: string): Promise<string | undefined>
}

export function createCacheLayout(home: string, locations?: CacheLocations): CacheLayout {
  async function movedRoot(): Promise<string | undefined> {
    const drive = locations?.configured('sandbox-caches')
    if (drive === undefined) return undefined
    await locations?.requireAvailable('sandbox-caches')
    return drive
  }

  async function movedCachesRoot(): Promise<string | undefined> {
    const drive = await movedRoot()
    return drive === undefined ? undefined : cachePlaces(home, drive).cachesRoot
  }

  async function cachesRoot(): Promise<string> {
    return cachePlaces(home, await movedRoot()).cachesRoot
  }

  return {
    cachesRoot,
    movedCachesRoot,
    async cache(name) {
      checkedName(name)
      return path.join(await cachesRoot(), name, 'cache')
    },
    async seedsRoot() {
      return cachePlaces(home, await movedRoot()).seedsRoot
    },
    async movedRootOf(dir) {
      const drive = locations?.configured('sandbox-caches')
      if (drive === undefined) return undefined
      if (isInside(drive, dir)) {
        await locations?.requireAvailable('sandbox-caches')
        const name = path.basename(path.dirname(dir))
        if (
          safeName.test(name) &&
          path.join(cachePlaces(home, drive).cachesRoot, name, 'cache') === dir
        )
          return drive
        throw new CacheLayoutError(`${dir} isn’t a cache folder`)
      }
      if (isInside(taskFoldersRoot(home), dir))
        throw new CacheLayoutError(`${dir} is in Ted’s folder, but caches are on another drive`)
      return undefined
    },
  }
}
