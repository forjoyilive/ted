import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createSandbox } from '../src/sandbox.ts'
import { namesXcodePlace, xcodeFolders, xcodeRules } from '../src/sandbox-xcode.ts'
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

const userTemp = '/var/folders/ab/cd/T'
const otherVolume = '/Volumes/Fast/.TemporaryItems/folders.501/TemporaryItems'
const folders = {
  saves: [`${userTemp}/TemporaryItems`, otherVolume],
  userTemp,
  manifestLogs: '/Users/me/Library/Caches/org.swift.swiftpm/manifests/ManifestLoading',
  moduleCache: '/var/folders/ab/cd/C/clang/ModuleCache',
  unlisted: [otherVolume],
}
const id = '0A1B2C3D-0A1B-0A1B-0A1B-0A1B2C3D4E5F'

function allowedBy(rules: readonly string[], file: string): boolean {
  return rules
    .filter((rule) => rule.startsWith('(allow '))
    .some((rule) =>
      [...rule.matchAll(/#"([^"]+)"/g)].some(
        ([, regex]) => regex !== undefined && new RegExp(regex).test(file),
      ),
    )
}

describe('the ios-xcode places', () => {
  const rules = xcodeRules(folders, ['/Users/me/w'], 0o754)

  test('each place is allowed by a rule and named by the hint', () => {
    for (const file of [
      `${userTemp}/TemporaryItems/NSIRD_xcodebuild_AbCdEf`,
      `${otherVolume}/NSIRD_swift-build_AbCdEf`,
      `${userTemp}/TemporaryDirectory.a1B2c3/Package.swift`,
      `${userTemp}/swbuild.tmp.a1B2c3d4`,
      `${userTemp}/actool-sprite-atlas-scratch-${id}/x`,
      `${userTemp}/${id}`,
      `${userTemp}/${id}/assets.uicatalog-journal`,
      `${userTemp}/${id}/AppIcon.icon.xcassets/x`,
      `${userTemp}/ibtoold-4242/IB/${id}.HostToRemote`,
      `${userTemp}/${id}.storyboard`,
      `${userTemp}/Untitled-a1B2c3d4.uicatalog`,
      `${userTemp}/.AppIcon_${id}-4242-0123456789ABCDEF.png-a1B2c3`,
      `${userTemp}/ResultBundle_2026-07-12_12-20-0046.xcresult/Info.plist`,
      `${userTemp}/_Users_me_w_sp_workspace-state.json.lock`,
      `${folders.manifestLogs}/Pkg.dia`,
      `${folders.moduleCache}/Swift-18Y2CYADWFGX0.swiftmodule`,
    ]) {
      expect(allowedBy(rules, file), file).toBe(true)
      expect(namesXcodePlace(`${file}: Operation not permitted`), file).toBe(true)
    }
  })

  test('a near miss is neither allowed nor named', () => {
    for (const file of [
      `${userTemp}/TemporaryItems/NSIRD_TextEdit_AbCdEf`,
      `${userTemp}/TemporaryDirectory.a1B2c`,
      `${userTemp}/ResultBundle_${id}.xcresult`,
      `${userTemp}/ted-${id.slice(0, 8)}`,
      `${userTemp}/xcrun_db`,
      `${folders.manifestLogs}/Pkg.txt`,
      '/var/folders/ab/cd/C/clang/Other/x',
    ]) {
      expect(allowedBy(rules, file), file).toBe(false)
      expect(namesXcodePlace(`${file}: Operation not permitted`), file).toBe(false)
    }
  })

  test('a long output line is matched in linear time', () => {
    const long = (name: string) => `${userTemp}/${name}: Operation not permitted`
    for (const [line, named] of [
      [long('_'.repeat(200_000)), false],
      [long(`${'_'.repeat(200_000)}.lock`), true],
      [long(`${id}/${'_'.repeat(200_000)}`), true],
      [long(`.${'_'.repeat(200_000)}.png`), false],
      [`${folders.manifestLogs}/${'_'.repeat(200_000)}: Operation not permitted`, false],
    ] as const) {
      const start = performance.now()
      expect(namesXcodePlace(line)).toBe(named)
      expect(performance.now() - start).toBeLessThan(1000)
    }
  })

  test('a lock file is allowed only for the command’s own folders, and links are refused', () => {
    expect(allowedBy(rules, `${userTemp}/_Users_other_sp_workspace-state.json.lock`)).toBe(false)
    expect(rules).toContain(
      `(deny file-link (regex #"^/var/folders/ab/cd/T/_[^/]*_[^/]+\\.lock$"))`,
    )
  })

  test('without a pipe mode the ibtoold pipes stay closed, and without the per-user temp folder only the other places stay', () => {
    const noPipes = xcodeRules(folders, [], undefined)
    expect(allowedBy(noPipes, `${userTemp}/ibtoold-4242/IB/${id}.HostToRemote`)).toBe(false)
    expect(noPipes).toContain(
      `(deny file-read-data (regex #"^/var/folders/ab/cd/T/ibtoold-[0-9]+(/IB)?/?$"))`,
    )
    const { userTemp: _, ...rest } = folders
    const noTemp = xcodeRules(rest, ['/Users/me/w'], 0o754)
    expect(allowedBy(noTemp, `${userTemp}/TemporaryDirectory.a1B2c3`)).toBe(false)
    expect(allowedBy(noTemp, `${userTemp}/TemporaryItems/NSIRD_xcodebuild_AbCdEf`)).toBe(true)
    expect(allowedBy(noTemp, `${folders.moduleCache}/x.pcm`)).toBe(true)
  })
})

describe('finding the ios-xcode folders', () => {
  const find = async (tedHome: string, perUserTemp: string, volume?: string) =>
    xcodeFolders({
      env: { HOME: path.join(root, 'home') },
      perUserTemp,
      userCache: async () => path.join(root, 'cache'),
      tedHome,
      externalStorage: [path.join(root, 'backups')],
      own: [path.join(tedHome, 'w')],
      volumeSaves: async () => volume,
    })

  test('finds every folder when Ted’s home is apart from them', async () => {
    const temp = path.join(root, 'T')
    const volume = path.join(root, 'volume', 'TemporaryItems')
    const found = await find(path.join(root, 'ted-home'), temp, volume)
    expect(found).toEqual({
      saves: [path.join(temp, 'TemporaryItems'), volume],
      userTemp: temp,
      manifestLogs: path.join(
        root,
        'home',
        'Library',
        'Caches',
        'org.swift.swiftpm',
        'manifests',
        'ManifestLoading',
      ),
      moduleCache: path.join(root, 'cache', 'clang', 'ModuleCache'),
      unlisted: [volume],
    })
  })

  test('leaves out the per-user temp folder when Ted’s home sits under a name Xcode writes there', async () => {
    const temp = path.join(root, 'T')
    for (const name of [
      'TemporaryDirectory.a1B2c3',
      id.toLowerCase(),
      'ibtoold-42',
      'swbuild.tmp.a1B2c3d4',
    ]) {
      const found = await find(path.join(temp, name, 'ted-home'), temp)
      expect(found.userTemp, name).toBeUndefined()
    }
    expect((await find(path.join(temp, 'ted-1', 'ted-home'), temp)).userTemp).toBe(temp)
  })

  test('leaves out a folder that holds or sits in Ted’s home, and a save folder on Ted’s storage', async () => {
    const inHome = await find(path.join(root, 'home'), path.join(root, 'home', 'T'))
    expect(inHome.saves).toEqual([])
    expect(inHome.userTemp).toBeUndefined()
    expect(inHome.manifestLogs).toBeUndefined()
    const onStorage = await find(
      path.join(root, 'ted-home'),
      path.join(root, 'T'),
      path.join(root, 'backups', 'TemporaryItems'),
    )
    expect(onStorage.saves).toEqual([path.join(root, 'T', 'TemporaryItems')])
    expect(onStorage.unlisted).toEqual([])
  })
})
