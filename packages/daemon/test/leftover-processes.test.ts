import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createCacheLayout } from '../src/cache-layout.ts'
import { lsofArgs, parseLsof, processesInside, taskFolder } from '../src/leftover-processes.ts'
import { sweepLeftovers } from '../src/tasks/leftovers.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ted-leftovers-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test('lsof field output gives each process’s working folder and executable', () => {
  const output = [
    'p101',
    'fcwd',
    'n/home/ted/worktrees/NB-1/widgets',
    'ftxt',
    'n/bin/sleep',
    'p202',
    'fcwd',
    'n/',
    'pnot-a-pid',
    'n/home/ted/worktrees/NB-2',
    '',
  ].join('\n')
  expect(parseLsof(output)).toEqual([
    { pid: 101, path: '/home/ted/worktrees/NB-1/widgets' },
    { pid: 101, path: '/bin/sleep' },
    { pid: 202, path: '/' },
  ])
})

test('lsof never checks files on disk and never names a file, so it can’t reach an attached drive', () => {
  for (const args of [lsofArgs(501, 'cwd,txt'), lsofArgs(501), lsofArgs(undefined)]) {
    expect(args).toContain('-b')
    expect(args.every((arg) => arg.startsWith('-') || /^[\d,a-z]+$/.test(arg))).toBe(true)
  }
  expect(lsofArgs(501, 'cwd,txt')).toEqual(
    expect.arrayContaining(['-a', '-u', '501', '-d', 'cwd,txt', '-Fpn']),
  )
})

test('a process matches only inside the Task’s own folder, and Ted’s own process never does', async () => {
  const list = async () => [
    { pid: 11, path: '/home/ted/worktrees/NB-1' },
    { pid: 12, path: '/home/ted/worktrees/NB-1/widgets/node_modules/.bin/ted' },
    { pid: 13, path: '/home/ted/worktrees/NB-10/widgets' },
    { pid: 14, path: '/home/ted/worktrees/NB-1-old' },
    { pid: 15, path: '/home/ted/plans/NB-1' },
    { pid: process.pid, path: '/home/ted/worktrees/NB-1/widgets' },
    { pid: 1, path: '/home/ted/worktrees/NB-1' },
  ]
  expect((await processesInside(['/home/ted/worktrees/NB-1'], list)).sort()).toEqual([11, 12])
  expect(await processesInside([], list)).toEqual([])
})

test('a Task folder is matched by its real path, and never through a link', async () => {
  const worktrees = path.join(dir, 'worktrees')
  await mkdir(path.join(worktrees, 'NB-1'), { recursive: true })
  await mkdir(path.join(dir, 'elsewhere'))
  await symlink(path.join(dir, 'elsewhere'), path.join(worktrees, 'NB-2'))
  const real = await realpath(worktrees)

  expect(await taskFolder(worktrees, 'NB-1')).toBe(path.join(real, 'NB-1'))
  expect(await taskFolder(worktrees, 'NB-3')).toBe(path.join(real, 'NB-3'))
  expect(await taskFolder(worktrees, 'NB-2')).toBeUndefined()
  expect(await taskFolder(worktrees, '../NB-1')).toBeUndefined()
  expect(await taskFolder(path.join(dir, 'missing'), 'NB-1')).toBeUndefined()
})

test('the start-up sweep removes only under plain roots, skips held Tasks and lists again before signalling', async () => {
  const home = path.join(dir, 'home')
  const outside = path.join(dir, 'outside')
  await mkdir(path.join(home, 'worktrees', 'NB-99', 'widgets'), { recursive: true })
  await mkdir(path.join(home, 'worktrees', 'NB-2', 'widgets'), { recursive: true })
  await mkdir(path.join(outside, 'NB-99'), { recursive: true })
  await symlink(outside, path.join(home, 'sandbox'))
  const real = await realpath(path.join(home, 'worktrees'))
  const lists: number[] = []
  const list = async () => {
    lists.push(lists.length)
    return lists.length === 1 ? [{ pid: 2 ** 30, path: path.join(real, 'NB-99', 'widgets') }] : []
  }

  const swept = await sweepLeftovers({
    home,
    list,
    graceMs: 0,
    hold: async (name, work) => {
      if (name !== 'NB-2') await work()
    },
  })

  expect(swept).toEqual({ tasks: ['NB-99'], processes: 0, folders: 1 })
  expect(lists.length).toBe(2)
  await expect(stat(path.join(home, 'worktrees', 'NB-99'))).rejects.toThrow()
  expect((await stat(path.join(home, 'worktrees', 'NB-2'))).isDirectory()).toBe(true)
  expect((await stat(path.join(outside, 'NB-99'))).isDirectory()).toBe(true)
})

test('a start-up sweep stopped while it lists processes removes nothing', async () => {
  const home = path.join(dir, 'home')
  await mkdir(path.join(home, 'worktrees', 'NB-99', 'widgets'), { recursive: true })
  const stop = new AbortController()

  const swept = await sweepLeftovers({
    home,
    signal: stop.signal,
    list: async () => {
      stop.abort()
      return []
    },
    hold: (_name, work) => work(),
  })

  expect(swept).toEqual({ tasks: [], processes: 0, folders: 0 })
  expect((await stat(path.join(home, 'worktrees', 'NB-99'))).isDirectory()).toBe(true)
})

function movedTo(drive: string, available: boolean) {
  return {
    configured: () => drive,
    requireAvailable: async () => {
      if (!available)
        throw new Error('Storage folder unavailable. Reconnect the drive and try again.')
    },
  }
}

test('the start-up sweep ends processes in a moved cache and removes its Task folder', async () => {
  const home = path.join(dir, 'home')
  const drive = path.join(dir, 'drive')
  await mkdir(path.join(home, 'worktrees'), { recursive: true })
  await mkdir(path.join(drive, 'tasks', 'NB-7', 'cache'), { recursive: true })
  await mkdir(path.join(drive, 'tasks', 'NB-8', 'cache'), { recursive: true })
  await mkdir(path.join(drive, 'tasks', 'not-a-task'), { recursive: true })
  const real = await realpath(path.join(drive, 'tasks'))
  const child = spawn('sleep', ['30'], { stdio: 'ignore' })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  try {
    const list = async () =>
      child.exitCode === null && child.signalCode === null && child.pid !== undefined
        ? [{ pid: child.pid, path: path.join(real, 'NB-7', 'cache') }]
        : []

    const swept = await sweepLeftovers({
      home,
      layout: createCacheLayout(home, movedTo(drive, true)),
      list,
      graceMs: 2_000,
      hold: async (name, work) => {
        if (name !== 'NB-8') await work()
      },
    })

    expect(swept).toEqual({ tasks: ['NB-7'], processes: 1, folders: 1 })
    await exited
    expect(child.signalCode).toBe('SIGTERM')
    await expect(stat(path.join(drive, 'tasks', 'NB-7'))).rejects.toThrow()
    expect((await stat(path.join(drive, 'tasks', 'NB-8'))).isDirectory()).toBe(true)
    expect((await stat(path.join(drive, 'tasks', 'not-a-task'))).isDirectory()).toBe(true)
  } finally {
    child.kill('SIGKILL')
  }
})

test('the start-up sweep removes nothing under a moved root replaced by a link during the sweep', async () => {
  const home = path.join(dir, 'home')
  const drive = path.join(dir, 'drive')
  const outside = path.join(dir, 'outside')
  await mkdir(path.join(home, 'worktrees'), { recursive: true })
  await mkdir(path.join(drive, 'tasks', 'NB-7', 'cache'), { recursive: true })
  await mkdir(path.join(outside, 'NB-7', 'kept'), { recursive: true })

  const swept = await sweepLeftovers({
    home,
    layout: createCacheLayout(home, movedTo(drive, true)),
    list: async () => [],
    graceMs: 0,
    hold: async (_name, work) => {
      await rename(path.join(drive, 'tasks'), path.join(drive, 'old'))
      await symlink(outside, path.join(drive, 'tasks'))
      await work()
    },
  })

  expect(swept).toEqual({ tasks: ['NB-7'], processes: 0, folders: 0 })
  expect((await stat(path.join(outside, 'NB-7', 'kept'))).isDirectory()).toBe(true)
  expect((await stat(path.join(drive, 'old', 'NB-7', 'cache'))).isDirectory()).toBe(true)
})

test('the start-up sweep never follows a link on the moved cache drive', async () => {
  const home = path.join(dir, 'home')
  const drive = path.join(dir, 'drive')
  const outside = path.join(dir, 'outside')
  await mkdir(path.join(home, 'worktrees'), { recursive: true })
  await mkdir(path.join(drive, 'tasks'), { recursive: true })
  await mkdir(path.join(outside, 'kept'), { recursive: true })
  await symlink(outside, path.join(drive, 'tasks', 'NB-7'))

  const swept = await sweepLeftovers({
    home,
    layout: createCacheLayout(home, movedTo(drive, true)),
    list: async () => [],
    graceMs: 0,
    hold: (_name, work) => work(),
  })

  expect(swept.tasks).toEqual(['NB-7'])
  expect((await stat(path.join(outside, 'kept'))).isDirectory()).toBe(true)
})

test('the start-up sweep removes nothing on a moved cache drive that fails its owner check during the sweep', async () => {
  const home = path.join(dir, 'home')
  const drive = path.join(dir, 'drive')
  await mkdir(path.join(home, 'worktrees', 'NB-7'), { recursive: true })
  await mkdir(path.join(drive, 'tasks', 'NB-7', 'cache'), { recursive: true })
  let available = true
  const errors: unknown[][] = []
  const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
    errors.push(args)
  })
  try {
    const swept = await sweepLeftovers({
      home,
      layout: createCacheLayout(home, {
        configured: () => drive,
        requireAvailable: async () => {
          if (!available) throw new Error('Storage folder unavailable.')
        },
      }),
      list: async () => [],
      graceMs: 0,
      hold: async (_name, work) => {
        available = false
        await work()
      },
    })

    expect(swept).toEqual({ tasks: ['NB-7'], processes: 0, folders: 1 })
    await expect(stat(path.join(home, 'worktrees', 'NB-7'))).rejects.toThrow()
    expect((await stat(path.join(drive, 'tasks', 'NB-7', 'cache'))).isDirectory()).toBe(true)
    expect(errors).toHaveLength(1)
  } finally {
    spy.mockRestore()
  }
})

test('with the moved cache drive unavailable, the sweep still cleans home and leaves the drive alone', async () => {
  const home = path.join(dir, 'home')
  const drive = path.join(dir, 'drive')
  await mkdir(path.join(home, 'worktrees', 'NB-99'), { recursive: true })
  await mkdir(path.join(drive, 'tasks', 'NB-7', 'cache'), { recursive: true })
  const real = await realpath(path.join(drive, 'tasks'))

  const swept = await sweepLeftovers({
    home,
    layout: createCacheLayout(home, movedTo(drive, false)),
    list: async () => [{ pid: 2 ** 30, path: path.join(real, 'NB-7', 'cache') }],
    graceMs: 0,
    hold: (_name, work) => work(),
  })

  expect(swept).toEqual({ tasks: ['NB-99'], processes: 0, folders: 1 })
  await expect(stat(path.join(home, 'worktrees', 'NB-99'))).rejects.toThrow()
  expect((await stat(path.join(drive, 'tasks', 'NB-7', 'cache'))).isDirectory()).toBe(true)
})
