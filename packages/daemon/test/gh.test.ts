import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createGh, GhError } from '../src/github/gh.ts'
import { waitUntil } from './helpers.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ted-gh-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test('close waits for running gh processes and refuses new ones', async () => {
  const bin = path.join(dir, 'gh')
  const entered = path.join(dir, 'entered')
  const release = path.join(dir, 'release')
  const log = path.join(dir, 'log')
  await writeFile(
    bin,
    `#!/bin/sh\necho "$1" >> "${log}"\ntouch "${entered}"\nwhile [ ! -e "${release}" ]; do sleep 0.01; done\necho late > "${path.join(dir, 'late')}"\necho ok\n`,
    { mode: 0o755 },
  )
  const gh = createGh({ locate: async () => ({ bin, env: process.env }) })
  const first = gh.run(['pr', 'list'])
  await waitUntil(async () => existsSync(entered), 'gh to start')

  const closed = gh.close()
  await expect(gh.run(['pr', 'view'])).rejects.toBeInstanceOf(GhError)
  await writeFile(release, '')
  await closed

  expect(existsSync(path.join(dir, 'late'))).toBe(true)
  expect(await first).toBe('ok\n')
  expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['pr'])
})

test('close kills a gh process that outlasts the grace period', async () => {
  const bin = path.join(dir, 'gh')
  const entered = path.join(dir, 'entered')
  await writeFile(
    bin,
    `#!/bin/sh\ntrap '' TERM\ntouch "${entered}"\nwhile true; do sleep 0.01; done\n`,
    { mode: 0o755 },
  )
  const gh = createGh({ locate: async () => ({ bin, env: process.env }), closeGraceMs: 50 })
  const stuck = gh.run(['pr', 'list'])
  const rejected = expect(stuck).rejects.toBeInstanceOf(GhError)
  await waitUntil(async () => existsSync(entered), 'gh to start')

  await gh.close()

  await rejected
})
