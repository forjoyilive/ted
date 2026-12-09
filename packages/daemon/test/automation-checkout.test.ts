import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { createCheckouts } from '../src/automations/checkout.ts'
import type { CacheLocations } from '../src/cache-layout.ts'
import { RequestError } from '../src/errors.ts'

let scratch: string | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  if (scratch) await rm(scratch, { recursive: true, force: true })
  scratch = undefined
})

function movedTo(drive: string, connected = true): CacheLocations {
  return {
    configured: (kind) => (kind === 'sandbox-caches' ? drive : undefined),
    async requireAvailable() {
      if (!connected) throw new RequestError(409, 'Storage folder unavailable.')
    },
  }
}

type CheckoutsOptions = Parameters<typeof createCheckouts>[0]

function checkouts(home: string, locations: CacheLocations) {
  const options: Partial<CheckoutsOptions> = {
    home,
    locations,
    stopApps: async () => {},
    env: () => ({}),
  }
  return createCheckouts(options as CheckoutsOptions)
}

test('removing an Automation removes its caches on a moved drive and nothing else there', async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-automation-checkout-'))
  const home = path.join(scratch, 'home')
  const drive = path.join(scratch, 'drive')
  const local = path.join(home, 'sandbox', 'automation-a1', 'cache')
  const moved = path.join(drive, 'tasks', 'automation-a1', 'cache')
  const other = path.join(drive, 'tasks', 'automation-a2', 'cache')
  const task = path.join(drive, 'tasks', 'NB-1', 'cache')
  for (const dir of [local, moved, other, task]) await mkdir(dir, { recursive: true })

  await checkouts(home, movedTo(drive)).forget('a1')

  expect(existsSync(path.dirname(local))).toBe(false)
  expect(existsSync(path.dirname(moved))).toBe(false)
  expect(existsSync(other)).toBe(true)
  expect(existsSync(task)).toBe(true)
})

test('removing an Automation ends processes running from its local and moved caches before removing them', async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-automation-checkout-'))
  const home = path.join(scratch, 'home')
  const drive = path.join(scratch, 'drive')
  const local = path.join(home, 'sandbox', 'automation-a1', 'cache')
  const moved = path.join(drive, 'tasks', 'automation-a1', 'cache')
  for (const dir of [local, moved]) await mkdir(dir, { recursive: true })
  const children = [local, moved].map((cwd) => spawn('sleep', ['30'], { cwd, stdio: 'ignore' }))
  const exited = children.map((child) => new Promise((resolve) => child.once('exit', resolve)))
  try {
    await checkouts(home, movedTo(drive)).forget('a1')

    await Promise.all(exited)
    expect(children.map((child) => child.signalCode)).toEqual(['SIGTERM', 'SIGTERM'])
    expect(existsSync(path.dirname(local))).toBe(false)
    expect(existsSync(path.dirname(moved))).toBe(false)
  } finally {
    for (const child of children) child.kill('SIGKILL')
  }
})

test('removing an Automation while the drive is disconnected leaves the moved caches and still removes local ones', async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-automation-checkout-'))
  const home = path.join(scratch, 'home')
  const drive = path.join(scratch, 'drive')
  const local = path.join(home, 'sandbox', 'automation-a1', 'cache')
  const moved = path.join(drive, 'tasks', 'automation-a1', 'cache')
  for (const dir of [local, moved]) await mkdir(dir, { recursive: true })

  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

  await checkouts(home, movedTo(drive, false)).forget('a1')

  expect(existsSync(path.dirname(local))).toBe(false)
  expect(existsSync(moved)).toBe(true)
  expect(logged).toHaveBeenCalledWith(
    expect.stringMatching(/Automation a1.*Storage folder unavailable/),
  )
})
