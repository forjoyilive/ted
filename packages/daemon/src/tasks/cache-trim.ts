import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { taskName } from './leftovers.ts'
import { plain } from './local-lifecycle.ts'
import { removeInside } from './remove-files.ts'

const dayMs = 24 * 60 * 60 * 1000
const gradleVersion = /^[0-9]+(\.[0-9]+)+(-[A-Za-z0-9.-]+)?$/
const gradleBuildCache = /^build-cache-[0-9]+$/

export interface CacheTrim {
  trim(): Promise<string[]>
  close(): Promise<void>
}

export type CacheActivity = 'busy' | { at: number }

export function createCacheTrim(options: {
  root: () => Promise<string>
  days: () => number | null
  activity: (displayId: string) => Promise<CacheActivity>
  now?: () => Date
}): CacheTrim {
  let running: Promise<string[]> | undefined
  let closed = false

  async function idle(displayId: string, days: number): Promise<boolean> {
    const activity = await options.activity(displayId)
    if (activity === 'busy') return false
    return (options.now?.() ?? new Date()).getTime() - activity.at > days * dayMs
  }

  async function trimAll(): Promise<string[]> {
    const days = options.days()
    if (days === null) return []
    const root = await options.root()
    const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const trimmed: string[] = []
    for (const displayId of names.filter((name) => taskName.test(name)).sort()) {
      if (closed) break
      try {
        const cache = path.join(root, displayId, 'cache')
        const targets = await buildOutput(root, cache)
        if (targets.length === 0 || !(await idle(displayId, days))) continue
        for (const [parent, name] of targets) await removeInside(parent, name)
        trimmed.push(displayId)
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
