import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import type { CacheLocations } from '../src/cache-layout.ts'
import { discard } from '../src/chats/checkout.ts'
import { createOwnerFiles } from '../src/code-copy.ts'
import { RequestError } from '../src/errors.ts'

let scratch: string | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  if (scratch) await rm(scratch, { recursive: true, force: true })
  scratch = undefined
})

test('discarding a checkout never follows a link out of its parent folder', async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-chat-checkout-'))
  const base = path.join(scratch, 'chat-code')
  const outside = path.join(scratch, 'outside')
  await mkdir(base)
  await mkdir(path.join(outside, 'repo'), { recursive: true })
  await writeFile(path.join(outside, 'repo', 'keep.txt'), 'keep')
  const linked = path.join(base, 'chat')
  await symlink(outside, linked)
  await mkdir(path.join(scratch, 'sandbox'))
  await symlink(outside, path.join(scratch, 'sandbox', 'chat-chat'))
  await discard(
    createOwnerFiles(scratch),
    [{ clone: outside, worktree: path.join(linked, 'repo') }],
    linked,
  )
  expect(existsSync(path.join(outside, 'repo', 'keep.txt'))).toBe(true)

  const plain = path.join(base, 'plain')
  await mkdir(path.join(plain, 'repo'), { recursive: true })
  const sandbox = path.join(scratch, 'sandbox', 'chat-plain')
  await mkdir(path.join(sandbox, 'cache'), { recursive: true })
  await discard(createOwnerFiles(scratch), [], plain)
  expect(existsSync(plain)).toBe(false)
  expect(existsSync(sandbox)).toBe(false)
})

function movedTo(drive: string, connected = true): CacheLocations {
  return {
    configured: (kind) => (kind === 'sandbox-caches' ? drive : undefined),
    async requireAvailable() {
      if (!connected) throw new RequestError(409, 'Storage folder unavailable.')
    },
  }
}

test('discarding a chat removes its caches on a moved drive and nothing else there', async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-chat-checkout-'))
  const drive = path.join(scratch, 'drive')
  const folder = path.join(scratch, 'chat-code', 'c1')
  await mkdir(path.join(folder, 'repo'), { recursive: true })
  const moved = path.join(drive, 'tasks', 'chat-c1', 'cache')
  const other = path.join(drive, 'tasks', 'chat-c2', 'cache')
  const task = path.join(drive, 'tasks', 'NB-1', 'cache')
  for (const dir of [moved, other, task]) await mkdir(dir, { recursive: true })

  await discard(createOwnerFiles(scratch, movedTo(drive)), [], folder)

  expect(existsSync(folder)).toBe(false)
  expect(existsSync(path.dirname(moved))).toBe(false)
  expect(existsSync(other)).toBe(true)
  expect(existsSync(task)).toBe(true)
})

test('discarding a chat ends processes running from its moved caches before removing them', async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-chat-checkout-'))
  const drive = path.join(scratch, 'drive')
  const folder = path.join(scratch, 'chat-code', 'c1')
  await mkdir(path.join(folder, 'repo'), { recursive: true })
  const moved = path.join(drive, 'tasks', 'chat-c1', 'cache')
  await mkdir(moved, { recursive: true })
  const child = spawn('sleep', ['30'], { cwd: moved, stdio: 'ignore' })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  try {
    await discard(createOwnerFiles(scratch, movedTo(drive)), [], folder)

    await exited
    expect(child.signalCode).toBe('SIGTERM')
    expect(existsSync(path.dirname(moved))).toBe(false)
  } finally {
    child.kill('SIGKILL')
  }
})

test('discarding a chat while the drive is disconnected leaves its moved caches', async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-chat-checkout-'))
  const drive = path.join(scratch, 'drive')
  const folder = path.join(scratch, 'chat-code', 'c1')
  await mkdir(path.join(folder, 'repo'), { recursive: true })
  const moved = path.join(drive, 'tasks', 'chat-c1', 'cache')
  await mkdir(moved, { recursive: true })

  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

  await discard(createOwnerFiles(scratch, movedTo(drive, false)), [], folder)

  expect(existsSync(folder)).toBe(false)
  expect(existsSync(moved)).toBe(true)
  expect(logged).toHaveBeenCalledWith(expect.stringMatching(/chat-c1.*Storage folder unavailable/))
})

test('discarding a chat never follows a moved drive folder that is a link', async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-chat-checkout-'))
  const drive = path.join(scratch, 'drive')
  const outside = path.join(scratch, 'outside')
  await mkdir(path.join(outside, 'chat-c1', 'cache'), { recursive: true })
  await mkdir(drive)
  await symlink(outside, path.join(drive, 'tasks'))
  const folder = path.join(scratch, 'chat-code', 'c1')
  await mkdir(folder, { recursive: true })

  await discard(createOwnerFiles(scratch, movedTo(drive)), [], folder)

  expect(existsSync(path.join(outside, 'chat-c1', 'cache'))).toBe(true)
})
