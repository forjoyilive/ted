import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createSandbox } from '../src/sandbox.ts'
import { skipInsideTedSandbox } from './support/ted-sandbox.ts'

const execFileAsync = promisify(execFile)

let root: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'ted-xcode-profile-')))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function darwinFolder(name: string): Promise<string> {
  const { stdout } = await execFileAsync('/usr/bin/getconf', [name])
  return realpath(stdout.trim())
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

async function xcodeOnlyLines(): Promise<string> {
  const tedHome = path.join(root, 'ted-home')
  const worktree = path.join(tedHome, 'worktrees', 'NB-1', 'widgets')
  const clone = path.join(tedHome, 'repos', 'k', 'widgets')
  const tmp = path.join(tedHome, 'sandbox', 'NB-1', 'tmp-1')
  const home = path.join(root, 'home')
  const volume = path.join(root, 'volume', '.TemporaryItems', 'folders.501', 'TemporaryItems')
  for (const dir of [worktree, clone, tmp, home, volume]) await mkdir(dir, { recursive: true })
  const sandbox = createSandbox({
    tedHome,
    env: () => ({ ...process.env, HOME: home }),
    platform: 'darwin',
    program: '/usr/bin/true',
    simulatorRuntimes: '/runtimes',
    volumeSaves: async (dir) => (dir.endsWith(`${path.sep}cache`) ? volume : undefined),
  })
  const scope = {
    writable: [worktree],
    readable: [clone],
    cache: path.join(tedHome, 'sandbox', 'NB-1', 'cache'),
    tmp,
  }
  const lines = async (groups: ['ios-xcode'] | []) =>
    (await sandbox.wrap(['/bin/sh', '-c'], { ...scope, groups })).argv.join('\n').split('\n')
  const plain = new Set(await lines([]))
  const added = (await lines(['ios-xcode'])).filter((line) => !plain.has(line))
  const swaps: [string, string][] = [
    [tedHome, '<ted-home>'],
    [home, '<home>'],
    [volume, '<volume-saves>'],
    [await darwinFolder('DARWIN_USER_CACHE_DIR'), '<user-cache>'],
    [await darwinFolder('DARWIN_USER_TEMP_DIR'), '<user-temp>'],
  ]
  let text = added.join('\n')
  for (const [from, to] of swaps) {
    for (const form of [
      escapeRegex(from.replaceAll('/', '_')),
      escapeRegex(from),
      from.replaceAll('/', '_'),
      from,
    ])
      text = text.replaceAll(form, to)
  }
  return text
    .replace(/umask [0-7]+ /g, 'umask <mask> ')
    .replace(/\(file-mode #o[0-7]+\)( \(require-not \(file-mode #o[0-7]+\)\))*/g, '<pipe mode>')
}

describe.runIf(process.platform === 'darwin')('the ios-xcode Seatbelt profile', () => {
  test('adds exactly the saved rules and parameters to a command’s profile', async (context) => {
    skipInsideTedSandbox(context)
    const saved = await readFile(path.join(import.meta.dirname, 'ios-xcode-profile.txt'), 'utf8')
    expect(`${await xcodeOnlyLines()}\n`).toBe(saved)
  })
})
