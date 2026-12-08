import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { type CacheActivity, createCacheTrim } from '../src/tasks/cache-trim.ts'

const day = 24 * 60 * 60 * 1000
let home: string
let root: string

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'ted-cache-trim-'))
  root = path.join(home, 'sandbox')
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const kept = [
  'xcode/swiftpm/pkg',
  'gradle/caches/modules-2/dep',
  'gradle/caches/journal-1/j',
  'gradle/wrapper/dists/w',
  'gradle/jdks/jdk',
  'cocoapods/repos/r',
  'app-node-modules/m',
]
const trimmed = [
  'xcode/DerivedData/Build',
  'xcode/ModuleCache/m',
  'gradle/caches/9.4.1/transforms',
  'gradle/caches/8.10-rc-1/kotlin-dsl',
  'gradle/caches/build-cache-1/b',
  'gradle/daemon/9.4.1',
]

async function makeCache(displayId: string): Promise<string> {
  const cache = path.join(root, displayId, 'cache')
  for (const dir of [...kept, ...trimmed]) await mkdir(path.join(cache, dir), { recursive: true })
  return cache
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  )

test('trims only build output, only for Tasks idle longer than the set days, and leaves busy Tasks and other folders alone', async () => {
  const idle = await makeCache('AM-1')
  const recent = await makeCache('AM-2')
  const busy = await makeCache('AM-3')
  const automation = await makeCache('automation-1a2b')
  const now = new Date('2026-12-10T00:00:00Z')
  let days: number | null = 3
  const activity = new Map<string, CacheActivity>([
    ['AM-1', { at: now.getTime() - 4 * day }],
    ['AM-2', { at: now.getTime() - 2 * day }],
    ['AM-3', 'busy'],
  ])
  const asked: string[] = []
  const trim = createCacheTrim({
    root: async () => root,
    days: () => days,
    activity: async (id) => {
      asked.push(id)
      return activity.get(id) ?? 'busy'
    },
    worktreesDir: path.join(home, 'worktrees'),
    list: async () => [],
    now: () => now,
  })

  days = null
  expect(await trim.trim()).toEqual([])
  expect(asked).toEqual([])
  days = 3
  expect(await trim.trim()).toEqual(['AM-1'])
  for (const dir of trimmed) expect(await exists(path.join(idle, dir))).toBe(false)
  for (const dir of kept) expect(await exists(path.join(idle, dir))).toBe(true)
  for (const cache of [recent, busy, automation])
    for (const dir of trimmed) expect(await exists(path.join(cache, dir))).toBe(true)
  expect(asked.filter((id) => id === 'AM-1')).toHaveLength(1)

  expect(await trim.trim()).toEqual([])
  expect(asked.filter((id) => id === 'AM-1')).toHaveLength(1)
})

test('never follows a link out of a cache', async () => {
  const cache = await makeCache('AM-1')
  const outside = path.join(home, 'outside')
  await mkdir(path.join(outside, 'transforms'), { recursive: true })
  await mkdir(path.join(outside, 'DerivedData'))
  await rm(path.join(cache, 'gradle', 'caches', '9.4.1'), { recursive: true })
  await symlink(outside, path.join(cache, 'gradle', 'caches', '9.4.1'))
  await rm(path.join(cache, 'xcode'), { recursive: true })
  await symlink(outside, path.join(cache, 'xcode'))
  const trim = createCacheTrim({
    root: async () => root,
    days: () => 3,
    activity: async () => ({ at: 0 }),
    worktreesDir: path.join(home, 'worktrees'),
    list: async () => [],
  })

  expect(await trim.trim()).toEqual(['AM-1'])
  expect((await readdir(outside)).sort()).toEqual(['DerivedData', 'transforms'])
  expect(await exists(path.join(cache, 'gradle', 'caches', 'build-cache-1'))).toBe(false)
  expect(await exists(path.join(cache, 'gradle', 'caches', 'modules-2', 'dep'))).toBe(true)
})

test('keeps a cache while a process lives in the Task’s folders, lists processes once a pass, re-checks after the idle check and clears leftover trash', async () => {
  const withProcess = await makeCache('AM-1')
  const swapped = await makeCache('AM-2')
  const worktrees = path.join(home, 'worktrees')
  await mkdir(path.join(worktrees, 'AM-1', 'app'), { recursive: true })
  await mkdir(path.join(root, 'trimmed-0123456789ab', 'old'), { recursive: true })
  const outside = path.join(home, 'outside')
  await mkdir(path.join(outside, 'DerivedData', 'mine'), { recursive: true })
  const realWorktrees = await realpath(worktrees)
  let lists = 0
  const trim = createCacheTrim({
    root: async () => root,
    days: () => 3,
    activity: async (id) => {
      if (id === 'AM-2') {
        await rm(path.join(swapped, 'xcode'), { recursive: true })
        await symlink(outside, path.join(swapped, 'xcode'))
      }
      return { at: 0 }
    },
    worktreesDir: worktrees,
    list: async () => {
      lists++
      return [{ pid: 999_999, path: path.join(realWorktrees, 'AM-1', 'app') }]
    },
  })

  expect(await trim.trim()).toEqual(['AM-2'])
  expect(lists).toBe(1)
  for (const dir of trimmed) expect(await exists(path.join(withProcess, dir))).toBe(true)
  expect(await exists(path.join(outside, 'DerivedData', 'mine'))).toBe(true)
  expect(await exists(path.join(swapped, 'gradle', 'caches', '9.4.1'))).toBe(false)
  expect((await readdir(root)).filter((name) => !name.startsWith('AM-'))).toEqual([])
})
