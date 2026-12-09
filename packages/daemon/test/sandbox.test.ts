import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createSocket as createDgram } from 'node:dgram'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { type AddressInfo, connect, createServer, type Server } from 'node:net'
import { homedir, tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { NamedSocket, SandboxAccess } from '@ted/protocol'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  createSandbox,
  SandboxUnavailable,
  type ServedPorts,
  unixSocketPaths,
  withSandboxEnv,
} from '../src/sandbox.ts'
import { openStorageLocations } from '../src/storage-locations.ts'
import { skipInsideTedSandbox } from './support/ted-sandbox.ts'

const execFileAsync = promisify(execFile)

let tedHome: string
let worktree: string
let clone: string
let tmp: string
let outside: string

const scope = () => ({
  writable: [worktree],
  readable: [clone],
  cache: path.join(tedHome, 'sandbox', 'NB-1', 'cache'),
  tmp,
})

async function makeHome(parent: string) {
  tedHome = await mkdtemp(path.join(parent, 'ted-sandbox-home-'))
  worktree = path.join(tedHome, 'worktrees', 'NB-1', 'widgets')
  clone = path.join(tedHome, 'repos', 'k', 'widgets')
  await mkdir(worktree, { recursive: true })
  await mkdir(clone, { recursive: true })
  tmp = path.join(tedHome, 'sandbox', 'NB-1', 'tmp-1')
  await mkdir(tmp, { recursive: true })
}

beforeEach(async () => {
  await makeHome(tmpdir())
  outside = await mkdtemp(path.join(tmpdir(), 'ted-sandbox-outside-'))
})

afterEach(async () => {
  for (const dir of [tedHome, outside]) await rm(dir, { recursive: true, force: true })
})

async function inSandbox(
  script: string,
  options: {
    sockets?: NamedSocket[]
    home?: string
    reads?: string[]
    groups?: SandboxAccess[]
    simulatorRuntimes?: string
    factoryCache?: string
  } = {},
) {
  const { sockets = [], home, reads = [], groups, simulatorRuntimes, factoryCache } = options
  const sandbox = createSandbox({
    tedHome,
    env: () => (home === undefined ? process.env : { ...process.env, HOME: home }),
    ...(simulatorRuntimes !== undefined && { simulatorRuntimes }),
  })
  const { argv, env } = await sandbox.wrap(['/bin/sh', '-c'], {
    ...scope(),
    sockets,
    reads,
    ...(groups !== undefined && { groups }),
    ...(factoryCache !== undefined && { factoryCache }),
  })
  const [command, ...args] = argv
  return execFileAsync(command, [...args, script], {
    cwd: worktree,
    env: withSandboxEnv(process.env, env),
  }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error: { code?: number; stdout?: string }) => ({
      code: error.code ?? 1,
      stdout: error.stdout ?? '',
    }),
  )
}

const socketPathLimit = process.platform === 'darwin' ? 103 : 107

function skipLongSockets(
  context: { skip: (condition: boolean, note?: string) => void },
  sockets: readonly string[],
): void {
  context.skip(
    sockets.some((socket) => Buffer.byteLength(socket) > socketPathLimit),
    `the temp folder ${tmpdir()} is too deep for a Unix socket path (at most ${socketPathLimit} bytes here), as it is inside Ted’s sandbox`,
  )
}

async function listen(socket: string): Promise<Server> {
  const server = createServer((connection) => connection.end())
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  return server
}

const tryConnect = (socket: string) =>
  `'${process.execPath}' -e "require('net').connect('${socket}').on('connect', () => { console.log('connected'); process.exit() }).on('error', () => { console.log('refused'); process.exit() })"`

const xcode: SandboxAccess[] = ['ios-xcode']

const tryTcp = (host: string, port: number) =>
  `'${process.execPath}' -e "const s = require('net').connect(${port}, '${host}'); s.setTimeout(2000, () => { console.log('timeout'); process.exit() }); s.on('connect', () => { console.log('connected'); process.exit() }).on('error', (e) => { console.log(e.code); process.exit() })"`

// TEST-NET-1 (RFC 5737) is never routed, so a refused connect there sends nothing anywhere.
const outsideAddress = '192.0.2.1'
const denyIp = '(deny network-outbound (remote ip "*:*"))'

async function listenTcp(): Promise<{ server: Server; port: number }> {
  const server = createServer((connection) => connection.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: (server.address() as AddressInfo).port }
}

const tryWrite = (file: string) => `echo x > '${file}' 2>/dev/null && echo wrote || echo refused`
const tryRead = (file: string) => `cat '${file}' >/dev/null 2>&1 && echo read || echo refused`

describe.runIf(process.platform === 'darwin')('the sandbox on macOS', () => {
  let userTemp: string
  let saves: string
  beforeEach(async (context) => {
    skipInsideTedSandbox(context)
    const { stdout } = await execFileAsync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'])
    userTemp = await realpath(stdout.trim())
    saves = path.join(userTemp, 'TemporaryItems')
    await rm(tedHome, { recursive: true, force: true })
    await makeHome(userTemp)
  })

  test('a sandboxed command writes its worktree, its own temp folder and the Task’s caches', async () => {
    await writeFile(path.join(clone, 'HEAD'), 'ref')
    const id = randomUUID()
    const xcodeSave = path.join(saves, `NSIRD_SWBBuildService_${id}`)
    const assetSave = path.join(saves, `NSIRD_actool_${id}`)
    const assetHelperSave = path.join(saves, `NSIRD_ibtoold_${id}`)
    const swiftSave = path.join(saves, `NSIRD_swift-build_${id}`)
    const otherSave = path.join(saves, `NSIRD_TextEdit_${id}`)
    const interfaceSave = path.join(saves, `NSIRD_ibtool_${id}`)
    const looseSave = path.join(saves, `ted-${id}`)
    await mkdir(otherSave, { recursive: true })
    const result = await inSandbox(
      [
        tryWrite(path.join(worktree, 'a.txt')),
        'echo x > "$TMPDIR/b.txt" && echo wrote',
        'mkdir -p "$npm_config_cache" && echo x > "$npm_config_cache/c" && echo wrote',
        'echo x > "$TED_DERIVED_DATA/d" && test -d "$TED_SWIFTPM_CACHE" && test -d "$CLANG_MODULE_CACHE_PATH" && test "$TED_SANDBOX" = 1 && test "$MAC_CHROMIUM_TMPDIR" = "$TMPDIR" && case "$JAVA_TOOL_OPTIONS" in *"-Djava.io.tmpdir=\\"$TMPDIR\\"") echo wrote ;; esac',
        'echo x > "$CP_HOME_DIR/e" && echo wrote',
        `mkdir '${xcodeSave}' && ${tryWrite(path.join(xcodeSave, 'x'))}`,
        `mkdir '${assetSave}' && ${tryWrite(path.join(assetSave, 'x'))}`,
        `mkdir '${assetHelperSave}' && ${tryWrite(path.join(assetHelperSave, 'x'))}`,
        `mkdir '${swiftSave}' && ${tryWrite(path.join(swiftSave, 'x'))}`,
        tryWrite(path.join(otherSave, 'x')),
        `mkdir '${interfaceSave}' && ${tryWrite(path.join(interfaceSave, 'x'))}`,
        tryWrite(looseSave),
        tryRead(path.join(clone, 'HEAD')),
        'echo "$TMPDIR"',
      ].join('; '),
      { groups: xcode },
    )
    expect(result.stdout.split('\n').slice(0, 13)).toEqual([
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'refused',
      'wrote',
      'refused',
      'read',
    ])
    expect(await readFile(path.join(worktree, 'a.txt'), 'utf8')).toBe('x\n')
    const cache = await realpath(scope().cache)
    expect(await readFile(path.join(cache, 'xcode', 'DerivedData', 'd'), 'utf8')).toBe('x\n')
    expect(await readFile(path.join(cache, 'cocoapods', 'e'), 'utf8')).toBe('x\n')
    expect(result.stdout).toContain(path.basename(tmp))
    for (const dir of [
      xcodeSave,
      assetSave,
      assetHelperSave,
      swiftSave,
      otherSave,
      interfaceSave,
      looseSave,
    ])
      await rm(dir, { recursive: true, force: true })
  })

  test('a sandboxed command makes and removes SwiftPM’s and Swift Build’s temp folders in the per-user temp folder, and nothing else there', async () => {
    const id = randomUUID()
    const longer = path.join(userTemp, `TemporaryDirectory.${id.slice(0, 6)}x`)
    const shorter = path.join(userTemp, `TemporaryDirectory.${id.slice(0, 5)}`)
    const swbuildLonger = path.join(userTemp, `swbuild.tmp.${id.slice(0, 8)}x`)
    const swbuildShorter = path.join(userTemp, `swbuild.tmp.${id.slice(0, 7)}`)
    const loose = path.join(userTemp, `ted-${id}`)
    const result = await inSandbox(
      [
        `d=$(mktemp -d '${userTemp}/TemporaryDirectory.XXXXXX') && echo x > "$d/Package.swift" && rm -r "$d" && test ! -e "$d" && echo wrote || echo refused`,
        `d=$(mktemp -d '${userTemp}/swbuild.tmp.XXXXXXXX') && echo x > "$d/build.db" && rm -r "$d" && test ! -e "$d" && echo wrote || echo refused`,
        `mkdir '${longer}' 2>/dev/null && echo wrote || echo refused`,
        `mkdir '${shorter}' 2>/dev/null && echo wrote || echo refused`,
        `mkdir '${swbuildLonger}' 2>/dev/null && echo wrote || echo refused`,
        `mkdir '${swbuildShorter}' 2>/dev/null && echo wrote || echo refused`,
        tryWrite(loose),
      ].join('; '),
      { groups: xcode },
    )
    expect(result.stdout.split('\n').slice(0, 7)).toEqual([
      'wrote',
      'wrote',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
    ])
    for (const dir of [longer, shorter, swbuildLonger, swbuildShorter, loose])
      await rm(dir, { recursive: true, force: true })
  })

  test('a sandboxed command writes actool’s temp items in the per-user temp folder, but no near-miss names, links or other kinds of file', async () => {
    const id = randomUUID().toUpperCase()
    const linkId = randomUUID().toUpperCase()
    const hardLinkId = randomUUID().toUpperCase()
    const pid = 900000 + Math.floor(Math.random() * 90000)
    const at = (name: string) => path.join(userTemp, name)
    const helper = at(`ibtoold-${pid}`)
    const linkedHelper = at(`ibtoold-${pid + 1}`)
    const catalog = at(`Untitled-${id.slice(0, 8)}.uicatalog`)
    const shortCatalog = at(`Untitled-${id.slice(0, 7)}.uicatalog`)
    const png = at(
      `.expo1024x1024_UIAppearanceAny_${id}-${pid}-${id.slice(0, 8)}${id.slice(-8)}.png-a1B2c3`,
    )
    const scratch = at(`actool-sprite-atlas-scratch-${id}`)
    const userHelper = at(`ibtoold-${pid + 2}`)
    await mkdir(path.join(userHelper, 'IB'), { recursive: true })
    const userPipe = path.join(userHelper, 'IB', `${id}.HostToRemote`)
    await execFileAsync('mkfifo', ['-m', '755', userPipe])
    const strictPipe = path.join(userHelper, 'IB', `${linkId}.RemoteToHost`)
    await execFileAsync('mkfifo', ['-m', '700', strictPipe])
    const attempt = (command: string) => `(${command}) 2>/dev/null && echo wrote || echo refused`
    const openPipe = (pipe: string) => `perl -e 'use Fcntl; sysopen(F, q(${pipe}), O_RDWR) or die'`
    const makePipe = (pipe: string) => `perl -MPOSIX -e 'mkfifo(q(${pipe}), 0777) or die'`
    const result = await inSandbox(
      [
        tryWrite(path.join(worktree, 'source.txt')),
        attempt(
          `mkdir '${at(id)}' && echo x > '${at(id)}/assets.uicatalog' && mkdir -p '${at(id)}/expo.icon.xcassets/expo_Assets' && echo x > '${at(id)}/${path.basename(png).slice(1, -7)}'`,
        ),
        attempt(`mkdir '${scratch}'`),
        attempt(
          `mkdir -p '${helper}/IB' && ${makePipe(`${helper}/IB/${id}.HostToRemote`)} && ${openPipe(`${helper}/IB/${id}.HostToRemote`)}`,
        ),
        attempt(`echo x > '${catalog}' && echo x > '${catalog}-journal'`),
        attempt(`echo x > '${png}'`),
        attempt(`mkdir '${helper}-x'`),
        attempt(`mkdir '${helper}/other'`),
        tryWrite(`${helper}/IB/x`),
        attempt(`ln -s '${outside}' '${linkedHelper}'`),
        attempt(`ln -s '${outside}' '${at(linkId)}'`),
        attempt(`ln '${path.join(worktree, 'source.txt')}' '${at(hardLinkId)}'`),
        tryWrite(shortCatalog),
        attempt(`mkfifo '${at(linkId)}'`),
        tryWrite(`${at(id)}/other.txt`),
        attempt(`mkdir '${at(id)}/other'`),
        `ls '${userHelper}' >/dev/null 2>&1 && echo listed || echo refused`,
        `ls '${userHelper}/IB' >/dev/null 2>&1 && echo listed || echo refused`,
        attempt(openPipe(userPipe)),
        attempt(`chmod 777 '${userPipe}'`),
        attempt(`rm '${userPipe}'`),
        attempt(openPipe(strictPipe)),
        attempt(`rm '${strictPipe}'`),
        attempt(
          `mkfifo '${helper}/IB/${linkId}.HostToRemote' && mv -f '${helper}/IB/${linkId}.HostToRemote' '${userPipe}'`,
        ),
        attempt(`chmod 777 '${userHelper}/IB'`),
      ].join('; '),
      { groups: xcode },
    )
    expect(result.stdout.trim().split('\n')).toEqual([
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'wrote',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
    ])
    expect((await stat(userPipe)).mode & 0o777).toBe(0o755)
    expect((await stat(strictPipe)).mode & 0o777).toBe(0o700)
    for (const item of [
      at(id),
      scratch,
      helper,
      userHelper,
      `${helper}-x`,
      linkedHelper,
      catalog,
      `${catalog}-journal`,
      png,
      at(linkId),
      at(hardLinkId),
      shortCatalog,
    ])
      await rm(item, { recursive: true, force: true })
  })

  test('a sandboxed command can’t make ibtoold’s pipes when the user’s own umask already masks others-execute', async () => {
    const helper = path.join(userTemp, `ibtoold-${900000 + Math.floor(Math.random() * 90000)}`)
    const previous = process.umask(0o027)
    try {
      const result = await inSandbox(
        `(mkdir -p '${helper}/IB' && mkfifo '${helper}/IB/${randomUUID().toUpperCase()}.HostToRemote') 2>/dev/null && echo wrote || echo refused`,
        { groups: xcode },
      )
      expect(result.stdout.trim()).toBe('refused')
    } finally {
      process.umask(previous)
      await rm(helper, { recursive: true, force: true })
    }
  })

  test('a sandboxed command writes ibtoold’s storyboard copy in the per-user temp folder, but no near-miss names, links, folders or ibtool’s FIFOs', async () => {
    const id = randomUUID().toUpperCase()
    const at = (name: string) => path.join(userTemp, name)
    const other = () => at(`${randomUUID().toUpperCase()}.storyboard`)
    const story = at(`${id}.storyboard`)
    const longer = at(`${id}.storyboardc`)
    const suffixed = at(`${id}x.storyboard`)
    const shorter = at(`${id.slice(1)}.storyboard`)
    const linked = other()
    const hardLinked = other()
    const folder = other()
    const pipe = (kind: string) =>
      at(`ibu3ZQEwAAAAC0hgEA9QEAAPUBAAA-IBTOOLD-${kind}.${id.replaceAll('-', '').slice(0, 10)}`)
    const items = [
      story,
      longer,
      suffixed,
      shorter,
      linked,
      hardLinked,
      folder,
      pipe('IN'),
      pipe('OUT'),
    ]
    const attempt = (command: string) => `(${command}) 2>/dev/null && echo wrote || echo refused`
    const result = await inSandbox(
      [
        tryWrite(path.join(worktree, 'source.txt')),
        attempt(
          `echo x > '${story}' && echo y >> '${story}' && chmod 600 '${story}' && touch '${story}' && rm '${story}' && echo x > '${story}'`,
        ),
        tryWrite(longer),
        tryWrite(suffixed),
        tryWrite(shorter),
        attempt(`ln -s '${outside}/x' '${linked}'`),
        attempt(`ln '${path.join(worktree, 'source.txt')}' '${hardLinked}'`),
        attempt(`mkdir '${folder}'`),
        attempt(`mkfifo '${pipe('IN')}'`),
        attempt(`mkfifo '${pipe('OUT')}'`),
      ].join('; '),
      { groups: xcode },
    )
    try {
      expect(result.stdout.trim().split('\n')).toEqual([
        'wrote',
        'wrote',
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
      ])
    } finally {
      for (const item of items) await rm(item, { recursive: true, force: true })
    }
  })

  test('a sandboxed command can’t reach ibtool’s shared-memory registry, so it can’t hand work to the user’s own ibtoold', async () => {
    const id = randomUUID().replaceAll('-', '').slice(0, 20)
    const existing = `ib${id}`
    const fresh = `ib${id.slice(0, 19)}x`
    const control = `ted${id}`
    const script = path.join(tmp, 'shm.py')
    await writeFile(
      script,
      [
        'import _posixshmem, os, sys',
        'op, name = sys.argv[1], sys.argv[2]',
        'flags = {"create": os.O_CREAT | os.O_RDWR, "read": os.O_RDONLY, "write": os.O_RDWR}',
        'try:',
        '    _posixshmem.shm_unlink(name) if op == "unlink" else os.close(_posixshmem.shm_open(name, flags[op], 0o600))',
        '    print("ok")',
        'except OSError:',
        '    print("refused")',
      ].join('\n'),
    )
    const shm = (op: string, name: string) => `/usr/bin/python3 '${script}' ${op} '${name}'`
    const outsideSandbox = async (op: string, name: string) =>
      (await execFileAsync('/usr/bin/python3', [script, op, name])).stdout.trim()
    expect(await outsideSandbox('create', existing)).toBe('ok')
    try {
      const result = await inSandbox(
        [
          shm('read', existing),
          shm('write', existing),
          shm('unlink', existing),
          shm('create', fresh),
          shm('create', control),
          shm('unlink', control),
        ].join('; '),
      )
      expect(result.stdout.trim().split('\n')).toEqual([
        'refused',
        'refused',
        'refused',
        'refused',
        'ok',
        'ok',
      ])
      expect(await outsideSandbox('read', existing)).toBe('ok')
    } finally {
      for (const name of [existing, fresh, control]) await outsideSandbox('unlink', name)
    }
  })

  test('a Ted home inside a lowercase UUID folder in the per-user temp folder gets no rules there', async () => {
    const folder = path.join(userTemp, randomUUID().toLowerCase())
    await mkdir(folder)
    await rm(tedHome, { recursive: true, force: true })
    await makeHome(folder)
    const result = await inSandbox(
      [
        tryWrite(path.join(folder, 'assets.uicatalog')),
        `d=$(mktemp -d '${userTemp}/TemporaryDirectory.XXXXXX' 2>/dev/null) && rm -r "$d" && echo wrote || echo refused`,
      ].join('; '),
      { groups: xcode },
    )
    expect(result.stdout.trim().split('\n')).toEqual(['refused', 'refused'])
    await rm(folder, { recursive: true, force: true })
  })

  test('a sandboxed command can’t list the per-user temp folder or its TemporaryItems folder, but reaches its own folders there by name', async () => {
    const tryList = (dir: string) => `ls '${dir}' >/dev/null 2>&1 && echo listed || echo refused`
    const xcodeSave = path.join(saves, `NSIRD_xcodebuild_${randomUUID()}`)
    const result = await inSandbox(
      [
        tryList(userTemp),
        tryList(`${userTemp}/`),
        tryList(saves),
        `cd '${userTemp}' && ${tryList('.')}`,
        `d=$(mktemp -d '${userTemp}/TemporaryDirectory.XXXXXX') && echo x > "$d/Package.swift" && ls "$d" && cat "$d/Package.swift" && rm -r "$d" && echo reached || echo refused`,
        `mkdir '${xcodeSave}' && echo x > '${xcodeSave}/x' && ls '${xcodeSave}' && echo reached || echo refused`,
      ].join('; '),
      { groups: xcode },
    )
    expect(result.stdout.trim().split('\n')).toEqual([
      'refused',
      'refused',
      'refused',
      'refused',
      'Package.swift',
      'x',
      'reached',
      'x',
      'reached',
    ])
    await rm(xcodeSave, { recursive: true, force: true })
  })

  test('with ios-xcode, a cache on another volume gets Xcode’s saves in that volume’s TemporaryItems folder', async () => {
    const volumeSaves = await realpath(await mkdtemp(path.join(outside, 'TemporaryItems-')))
    const sibling = await realpath(await mkdtemp(path.join(outside, 'sibling-')))
    const asked: string[] = []
    const sandbox = createSandbox({
      tedHome,
      env: () => process.env,
      volumeSaves: async (dir) => {
        asked.push(dir)
        return dir.endsWith(`${path.sep}cache`) ? volumeSaves : undefined
      },
    })
    const run = async (groups?: SandboxAccess[]) => {
      const { argv, env } = await sandbox.wrap(['/bin/sh', '-c'], {
        ...scope(),
        sockets: [],
        reads: [outside],
        ...(groups !== undefined && { groups }),
      })
      const [command, ...args] = argv
      const script = [
        `mkdir '${volumeSaves}/NSIRD_xcodebuild_${randomUUID()}' 2>/dev/null && echo wrote || echo refused`,
        `mkdir '${volumeSaves}/NSIRD_TextEdit_${randomUUID()}' 2>/dev/null && echo wrote || echo refused`,
        `ls '${volumeSaves}' >/dev/null 2>&1 && echo listed || echo refused`,
        `ls '${sibling}' >/dev/null 2>&1 && echo listed || echo refused`,
      ].join('; ')
      const { stdout } = await execFileAsync(command, [...args, script], {
        cwd: worktree,
        env: withSandboxEnv(process.env, env),
      })
      return stdout.trim().split('\n')
    }
    expect(await run()).toEqual(['refused', 'refused', 'listed', 'listed'])
    expect(asked).toEqual([])
    expect(await run(xcode)).toEqual(['wrote', 'refused', 'refused', 'listed'])
    expect(asked).toContain(path.join(await realpath(tedHome), 'sandbox', 'NB-1', 'cache'))
  })

  test('a volume save folder that overlaps Ted’s home, in any case or as a ..-named child, gets no rule', async () => {
    const home = await realpath(tedHome)
    const dotted = path.join(home, '..disk')
    await mkdir(dotted)
    for (const found of [
      path.join(path.dirname(home), path.basename(home).toUpperCase()),
      dotted,
    ]) {
      const sandbox = createSandbox({
        tedHome,
        env: () => process.env,
        volumeSaves: async () => found,
      })
      const { argv, env } = await sandbox.wrap(['/bin/sh', '-c'], {
        ...scope(),
        sockets: [],
        reads: [],
        groups: xcode,
      })
      const [command, ...args] = argv
      const { stdout } = await execFileAsync(
        command,
        [
          ...args,
          `mkdir '${found}/NSIRD_xcodebuild_${randomUUID()}' 2>/dev/null && echo wrote || echo refused`,
        ],
        { cwd: worktree, env: withSandboxEnv(process.env, env) },
      )
      expect(stdout.trim()).toBe('refused')
    }
  })

  test('without ios-xcode, a sandboxed command gets none of Xcode’s folders and runs with the daemon’s own umask', async () => {
    const id = randomUUID()
    const xcodeSave = path.join(saves, `NSIRD_xcodebuild_${id}`)
    const helper = path.join(userTemp, `ibtoold-${900000 + Math.floor(Math.random() * 90000)}`)
    const home = await realpath(outside)
    const logs = path.join(
      home,
      'Library',
      'Caches',
      'org.swift.swiftpm',
      'manifests',
      'ManifestLoading',
    )
    await mkdir(logs, { recursive: true })
    const previous = process.umask(0o022)
    try {
      const script = [
        `mkdir '${xcodeSave}' 2>/dev/null && echo wrote || echo refused`,
        `d=$(mktemp -d '${userTemp}/TemporaryDirectory.XXXXXX' 2>/dev/null) && rm -r "$d" && echo wrote || echo refused`,
        `d=$(mktemp -d '${userTemp}/swbuild.tmp.XXXXXXXX' 2>/dev/null) && rm -r "$d" && echo wrote || echo refused`,
        `mkdir '${helper}' 2>/dev/null && echo wrote || echo refused`,
        tryWrite(path.join(logs, 'apple.dia')),
        'umask',
      ].join('; ')
      const without = await inSandbox(script, { home })
      expect(without.stdout.trim().split('\n')).toEqual([
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        '0022',
      ])
      const granted = await inSandbox(script, { home, groups: xcode })
      expect(granted.stdout.trim().split('\n')).toEqual([
        'wrote',
        'wrote',
        'wrote',
        'wrote',
        'wrote',
        '0023',
      ])
    } finally {
      process.umask(previous)
      for (const dir of [xcodeSave, helper]) await rm(dir, { recursive: true, force: true })
    }
  })

  test('ios-xcode reads iPhoneOS Simulator runtime mounts and nothing else beside them', async () => {
    const mounts = await realpath(outside)
    const runtime = path.join(mounts, 'com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.wYKdh7')
    const profile = path.join(runtime, 'Library', 'Info.plist')
    const watch = path.join(mounts, 'com.apple.watchOS.SimulatorRuntime-v24.2.1.0.AbCdEf', 'a')
    const other = path.join(mounts, 'com.apple.iPhoneOS.SimulatorRuntimeX', 'a')
    for (const file of [profile, watch, other]) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, 'x')
    }
    const script = [
      tryRead(profile),
      `ls '${runtime}' >/dev/null 2>&1 && echo read || echo refused`,
      tryRead(watch),
      tryRead(other),
      `ls '${mounts}' >/dev/null 2>&1 && echo read || echo refused`,
      tryWrite(profile),
      tryWrite(path.join(runtime, 'new')),
    ].join('; ')
    const granted = await inSandbox(script, { groups: xcode, simulatorRuntimes: mounts })
    expect(granted.stdout.trim().split('\n')).toEqual([
      'read',
      'read',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
    ])
    const without = await inSandbox(script, { simulatorRuntimes: mounts })
    expect(without.stdout.trim().split('\n').slice(0, 2)).toEqual(['refused', 'refused'])
  })

  test('git reads the worktree through the Task’s clone', async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileAsync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
        cwd,
      })
    await git(clone, 'init', '-q', '-b', 'main')
    await writeFile(path.join(clone, 'a.txt'), 'a')
    await git(clone, 'add', '.')
    await git(clone, 'commit', '-qm', 'first')
    await rm(worktree, { recursive: true })
    await git(clone, 'worktree', 'add', '-q', '-b', 'task', worktree)
    const result = await inSandbox('echo b > b.txt; git status --porcelain; git log --format=%s')
    expect(result.stdout.trim().split('\n')).toEqual(['?? b.txt', 'first'])
  })

  test('it can’t read TED_HOME’s keys or another Task’s worktree', async () => {
    const other = path.join(tedHome, 'worktrees', 'NB-2', 'widgets')
    await mkdir(other, { recursive: true })
    await writeFile(path.join(other, 'secret.txt'), 'secret')
    await writeFile(path.join(tedHome, 'daemon.json'), '{"token":"x"}')
    const result = await inSandbox(
      [
        tryRead(path.join(tedHome, 'daemon.json')),
        tryRead(path.join(other, 'secret.txt')),
        `ls '${tedHome}' >/dev/null 2>&1 && echo listed || echo refused`,
      ].join('; '),
    )
    expect(result.stdout.trim().split('\n')).toEqual(['refused', 'refused', 'refused'])
  })

  test('it can’t write the rest of TED_HOME, the daemon’s temp folder or the home folder', async () => {
    const homeFile = path.join(homedir(), `.ted-sandbox-${randomUUID()}`)
    await writeFile(path.join(tedHome, 'daemon.json'), '{}')
    try {
      const result = await inSandbox(
        [
          tryWrite(path.join(tedHome, 'daemon.json')),
          tryWrite(path.join(tedHome, 'run-token.key')),
          tryWrite(path.join(outside, 'c.txt')),
          tryWrite(homeFile),
          tryWrite(path.join(homedir(), '.npm', `ted-${randomUUID()}`)),
          `ln -s /etc '${path.join(worktree, 'link')}' && ${tryWrite(path.join(worktree, 'link', 'x'))}`,
        ].join('; '),
      )
      expect(result.stdout.trim().split('\n')).toEqual([
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
      ])
      expect(await readFile(path.join(tedHome, 'daemon.json'), 'utf8')).toBe('{}')
      await expect(readFile(homeFile)).rejects.toThrow()
    } finally {
      await rm(homeFile, { force: true })
    }
  })

  test('it can’t read or write the personal folders macOS guards, except its own folders in one', async () => {
    const home = await realpath(outside)
    await mkdir(path.join(home, 'Desktop'))
    await writeFile(path.join(home, 'Desktop', 'secret.txt'), 'secret')
    await mkdir(path.join(home, 'Library', 'Mobile Documents'), { recursive: true })
    await writeFile(path.join(home, 'Library', 'Mobile Documents', 'cloud.txt'), 'cloud')
    tedHome = path.join(home, 'Documents', 'ted-home')
    worktree = path.join(tedHome, 'worktrees', 'NB-1', 'widgets')
    clone = path.join(tedHome, 'repos', 'k', 'widgets')
    tmp = path.join(tedHome, 'sandbox', 'NB-1', 'tmp-1')
    for (const dir of [worktree, clone, tmp]) await mkdir(dir, { recursive: true })
    await writeFile(path.join(worktree, 'own.txt'), 'own')
    await writeFile(path.join(home, 'Documents', 'letter.txt'), 'letter')

    const result = await inSandbox(
      [
        tryRead(path.join(home, 'Desktop', 'secret.txt')),
        tryRead(path.join(home, 'Library', 'Mobile Documents', 'cloud.txt')),
        tryRead(path.join(home, 'Documents', 'letter.txt')),
        `ls '${path.join(home, 'Documents')}' >/dev/null 2>&1 && echo listed || echo refused`,
        tryRead(path.join(worktree, 'own.txt')),
        tryWrite(path.join(worktree, 'new.txt')),
      ].join('; '),
      { home },
    )
    expect(result.stdout.trim().split('\n')).toEqual([
      'refused',
      'refused',
      'refused',
      'refused',
      'read',
      'wrote',
    ])
  })

  test('it reads no credentials in the home folder, only Git’s settings, toolchains and what the Factory lists', async () => {
    const home = await realpath(outside)
    const files = {
      ssh: path.join(home, '.ssh', 'id_ed25519'),
      aws: path.join(home, '.aws', 'credentials'),
      gh: path.join(home, '.config', 'gh', 'hosts.yml'),
      npmrc: path.join(home, '.npmrc'),
      gitCredentials: path.join(home, '.config', 'git', 'credentials'),
      gemCredentials: path.join(home, '.gem', 'credentials'),
      gitconfig: path.join(home, '.gitconfig'),
      xdgGitconfig: path.join(home, '.config', 'git', 'config'),
      gem: path.join(home, '.gem', 'ruby', '3.3.0', 'bin', 'pod'),
      nvm: path.join(home, '.nvm', 'alias', 'default'),
      desktop: path.join(home, 'Desktop', 'notes.txt'),
    }
    for (const file of Object.values(files)) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, 'x')
    }
    const script = [
      ...Object.values(files).map(tryRead),
      `ls '${home}' >/dev/null 2>&1 && echo listed || echo refused`,
      `'${process.execPath}' -e "console.log('node ran')"`,
    ].join('; ')

    const plain = await inSandbox(script, { home })
    expect(plain.stdout.trim().split('\n')).toEqual([
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'read',
      'read',
      'read',
      'read',
      'refused',
      'refused',
      'node ran',
    ])

    const listed = await inSandbox(script, { home, reads: ['~/.config/gh', '~/Desktop'] })
    expect(listed.stdout.trim().split('\n')).toEqual([
      'refused',
      'refused',
      'read',
      'refused',
      'refused',
      'refused',
      'read',
      'read',
      'read',
      'read',
      'refused',
      'refused',
      'node ran',
    ])
  })

  test('a file outside the base read set can’t be read or listed', async () => {
    await writeFile(path.join(outside, 'secret.txt'), 'secret')
    const result = await inSandbox(
      [
        tryRead(path.join(outside, 'secret.txt')),
        `ls '${outside}' >/dev/null 2>&1 && echo listed || echo refused`,
        tryRead('/etc/hosts'),
        tryRead('/usr/bin/true'),
      ].join('; '),
    )
    expect(result.stdout.trim().split('\n')).toEqual(['refused', 'refused', 'read', 'read'])
  })

  test('it reads the DNS settings in /etc/resolv.conf, but nothing else in /private/var/run', async () => {
    const result = await inSandbox(
      [tryRead('/etc/resolv.conf'), tryRead('/private/var/run/utmpx')].join('; '),
    )
    expect(result.stdout.trim().split('\n')).toEqual(['read', 'refused'])
  })

  test('a scope limited to its own temp folder can’t write /private/tmp or the per-user temp folder', async () => {
    const sandbox = createSandbox({ tedHome, env: () => process.env })
    const shared = path.join('/private/tmp', `ted-sandbox-${randomUUID()}`)
    const swift = path.join(userTemp, `TemporaryDirectory.${randomUUID().slice(0, 6)}`)
    const script = `${tryWrite(shared)}; mkdir '${swift}' 2>/dev/null && echo made || echo refused; ${tryWrite(path.join(tmp, 'own'))}`
    try {
      const { argv, env } = await sandbox.wrap(['/bin/sh', '-c'], {
        ...scope(),
        ownTempOnly: true,
        groups: ['ios-xcode', 'shared-tmp'],
      })
      const [command, ...args] = argv
      const { stdout } = await execFileAsync(command, [...args, script], {
        cwd: worktree,
        env: { ...process.env, ...env },
      })
      expect(stdout.trim().split('\n')).toEqual(['refused', 'refused', 'wrote'])
    } finally {
      await rm(shared, { force: true })
      await rm(swift, { recursive: true, force: true })
    }
  })

  test('the shared /private/tmp is closed unless the command has shared-tmp', async () => {
    const id = randomUUID()
    const planted = path.join('/private/tmp', `ted-sandbox-${id}-planted`)
    const made = path.join('/private/tmp', `ted-sandbox-${id}-made`)
    await writeFile(planted, 'x')
    const script = (target: string) =>
      [
        tryWrite(target),
        `ln -s '${outside}' '${target}.link' 2>/dev/null && echo linked || echo refused`,
        tryRead(planted),
        tryWrite(`/tmp/ted-sandbox-${id}-via-link`),
      ].join('; ')
    try {
      const plain = await inSandbox(script(made))
      expect(plain.stdout.trim().split('\n')).toEqual(['refused', 'refused', 'refused', 'refused'])
      const others = await inSandbox(script(made), { groups: xcode })
      expect(others.stdout.trim().split('\n')).toEqual(['refused', 'refused', 'refused', 'refused'])
      const shared = await inSandbox(script(made), { groups: ['shared-tmp'] })
      expect(shared.stdout.trim().split('\n')).toEqual(['wrote', 'linked', 'read', 'wrote'])
    } finally {
      for (const file of [planted, made, `${made}.link`, `/private/tmp/ted-sandbox-${id}-via-link`])
        await rm(file, { force: true })
    }
  })

  test('only the factory-cache group writes the Factory’s shared folder and names it in TED_FACTORY_CACHE', async () => {
    const factoryCache = path.join(tedHome, 'factory-cache', 'factory-1')
    await mkdir(factoryCache, { recursive: true })
    const script = `echo "\${TED_FACTORY_CACHE:-unset}"; ${tryWrite(path.join(factoryCache, 'stub-build'))}`
    const plain = await inSandbox(script, { factoryCache })
    expect(plain.stdout.trim().split('\n')).toEqual(['unset', 'refused'])
    const shared = await inSandbox(script, { factoryCache, groups: ['factory-cache'] })
    expect(shared.stdout.trim().split('\n')).toEqual([await realpath(factoryCache), 'wrote'])
  })

  test('it writes plain .dia files in SwiftPM’s ManifestLoading folder and nothing else in SwiftPM’s caches', async () => {
    const home = await realpath(outside)
    const manifests = path.join(home, 'Library', 'Caches', 'org.swift.swiftpm', 'manifests')
    const logs = path.join(manifests, 'ManifestLoading')
    const target = path.join(home, 'target.txt')
    await writeFile(target, 'keep')
    const result = await inSandbox(
      [
        tryWrite(path.join(logs, 'apple.dia')),
        `ln -s '${target}' '${path.join(logs, 'linked.dia')}' 2>/dev/null && echo wrote || echo refused`,
        `ln '${target}' '${path.join(logs, 'hard.dia')}' 2>/dev/null && echo wrote || echo refused`,
        `echo own > own.txt && ln own.txt '${path.join(logs, 'own.dia')}' 2>/dev/null && echo wrote || echo refused`,
        `mkdir '${path.join(logs, 'folder.dia')}' 2>/dev/null && echo wrote || echo refused`,
        tryWrite(path.join(logs, 'apple.txt')),
        tryWrite(path.join(manifests, 'manifest.db')),
        `mv '${logs}' '${path.join(manifests, 'moved')}' 2>/dev/null && echo wrote || echo refused`,
      ].join('; '),
      { home, groups: xcode },
    )
    expect(result.stdout.trim().split('\n')).toEqual([
      'wrote',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
    ])
    expect(await readFile(target, 'utf8')).toBe('keep')
  })

  test('it opens no SwiftPM folder that leads somewhere else through a link', async () => {
    const home = await realpath(outside)
    const manifests = path.join(home, 'Library', 'Caches', 'org.swift.swiftpm', 'manifests')
    const elsewhere = path.join(home, 'elsewhere')
    await mkdir(manifests, { recursive: true })
    await mkdir(elsewhere)
    await symlink(elsewhere, path.join(manifests, 'ManifestLoading'))
    const result = await inSandbox(tryWrite(path.join(manifests, 'ManifestLoading', 'apple.dia')), {
      home,
      groups: xcode,
    })
    expect(result.stdout.trim()).toBe('refused')
  })

  test('with ios-xcode it writes the per-user Clang module cache, xcodebuild’s result bundles and SwiftPM’s locks for its own folders, but no links', async (context) => {
    const { stdout } = await execFileAsync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'])
    const modules = path.join(await realpath(stdout.trim()), 'clang', 'ModuleCache')
    const id = randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()
    const hashed = path.join(modules, `TED${id}`)
    const swiftModule = path.join(modules, `Swift-TED${id}.swiftmodule`)
    const digits = String(Math.floor(Math.random() * 10000)).padStart(4, '0')
    const bundle = path.join(userTemp, `ResultBundle_1999-01-01_00-00-${digits}.xcresult`)
    const existed = await stat(bundle).then(
      () => true,
      () => false,
    )
    context.skip(existed, `${bundle} already exists, so this run leaves it alone`)
    const nearBundle = path.join(userTemp, `ResultBundle_${id}.xcresult`)
    const lock = path.join(
      userTemp,
      `${worktree.replaceAll('/', '_')}_sp_workspace-state.json.lock`,
    )
    const otherLock = path.join(userTemp, `_TED${id}_sp_workspace-state.json.lock`)
    const target = path.join(worktree, 'target.txt')
    await writeFile(target, 'keep')
    const script = [
      tryWrite(lock),
      tryWrite(otherLock),
      `mkdir '${hashed}' 2>/dev/null && echo x > '${hashed}/Foundation-${id}.pcm' && echo wrote || echo refused`,
      tryWrite(swiftModule),
      `mkdir '${bundle}' 2>/dev/null && echo x > '${bundle}/Info.plist' && echo wrote || echo refused`,
      `mkdir '${nearBundle}' 2>/dev/null && echo wrote || echo refused`,
      `ln -s '${target}' '${path.join(modules, `linked-${id}`)}' 2>/dev/null && echo wrote || echo refused`,
      `ln '${target}' '${path.join(modules, `hard-${id}.pcm`)}' 2>/dev/null && echo wrote || echo refused`,
    ].join('; ')
    try {
      const without = await inSandbox(script)
      expect(without.stdout.trim().split('\n')).toEqual([
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
        'refused',
      ])
      const granted = await inSandbox(script, { groups: xcode })
      expect(granted.stdout.trim().split('\n')).toEqual([
        'wrote',
        'refused',
        'wrote',
        'wrote',
        'wrote',
        'refused',
        'refused',
        'refused',
      ])
      expect(await readFile(path.join(hashed, `Foundation-${id}.pcm`), 'utf8')).toBe('x\n')
      expect(await readFile(target, 'utf8')).toBe('keep')
    } finally {
      for (const item of [hashed, swiftModule, bundle, nearBundle, lock, otherLock])
        await rm(item, { recursive: true, force: true })
      for (const name of [`linked-${id}`, `hard-${id}.pcm`])
        await rm(path.join(modules, name), { force: true })
    }
  })

  test('a Ted home with a double quote in its path still runs ios-xcode commands, with no lock grant for its folders', async () => {
    const parent = await mkdtemp(path.join(userTemp, 'ted-quote"-'))
    await rm(tedHome, { recursive: true, force: true })
    await makeHome(parent)
    const lock = path.join(
      userTemp,
      `${worktree.replaceAll('/', '_')}_sp_workspace-state.json.lock`,
    )
    try {
      const result = await inSandbox(['echo ran', tryWrite(lock)].join('; '), { groups: xcode })
      expect(result.stdout.trim().split('\n')).toEqual(['ran', 'refused'])
    } finally {
      await rm(lock, { force: true })
      await rm(parent, { recursive: true, force: true })
    }
  })

  test('a scope limited to its own temp folder gets no SwiftPM ManifestLoading grant', async () => {
    const home = await realpath(outside)
    const logs = path.join(
      home,
      'Library',
      'Caches',
      'org.swift.swiftpm',
      'manifests',
      'ManifestLoading',
    )
    await mkdir(logs, { recursive: true })
    const sandbox = createSandbox({ tedHome, env: () => ({ ...process.env, HOME: home }) })
    const { argv, env } = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), ownTempOnly: true })
    const [command, ...args] = argv
    const { stdout } = await execFileAsync(
      command,
      [...args, tryWrite(path.join(logs, 'apple.dia'))],
      {
        cwd: worktree,
        env: { ...process.env, ...env },
      },
    )
    expect(stdout.trim()).toBe('refused')
  })

  test('it can’t hand work to launchd or write preferences through cfprefsd', async () => {
    const label = `ted.sandbox.${randomUUID()}`
    const marker = path.join(outside, 'launched')
    try {
      const result = await inSandbox(
        [
          `launchctl submit -l ${label} -- /usr/bin/touch '${marker}' 2>/dev/null && echo submitted || echo refused`,
          `defaults write ${label} k v 2>/dev/null && echo written || echo refused`,
          'open -g -a Finder 2>/dev/null && echo opened || echo refused',
        ].join('; '),
      )
      expect(result.stdout.trim().split('\n')).toEqual(['refused', 'refused', 'refused'])
    } finally {
      await execFileAsync('launchctl', ['remove', label]).catch(() => undefined)
      await execFileAsync('defaults', ['delete', label]).catch(() => undefined)
    }
  })
  test('it reaches only the listed system services, so not the keychain or the pasteboard', async () => {
    const result = await inSandbox(
      [
        'security show-keychain-info /Library/Keychains/System.keychain >/dev/null 2>&1 && echo keychain || echo refused',
        'pbpaste >/dev/null 2>&1 && echo pasteboard || echo refused',
        'id -un',
        `node -e 'require("node:dns").lookup("localhost", (e) => console.log(e ? "no dns" : "dns"))'`,
      ].join('; '),
    )
    expect(result.stdout.trim().split('\n')).toEqual([
      'refused',
      'refused',
      userInfo().username,
      'dns',
    ])
  })

  test('only a sandbox with the electron group reaches launchservicesd and the window server, and it says so in its environment', async () => {
    const sandbox = createSandbox({ tedHome, env: () => process.env })
    const plain = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), groups: ['ios-xcode'] })
    const electron = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), groups: ['electron'] })
    for (const service of [
      'com.apple.coreservices.launchservicesd',
      'com.apple.windowserver.active',
    ]) {
      expect(plain.argv.join('\n')).not.toContain(service)
      expect(electron.argv.join('\n')).toContain(`(global-name "${service}")`)
    }
    expect(plain.env.TED_SANDBOX_ELECTRON).toBeUndefined()
    expect(electron.env.TED_SANDBOX_ELECTRON).toBe('1')
  })

  test('only the ios-simulator group reads the simulator device folders, and only android-emulator reads the Android SDK', async () => {
    const home = await realpath(outside)
    const device = path.join(home, 'Library', 'Developer', 'CoreSimulator', 'Devices', 'set.plist')
    const xcodeData = path.join(home, 'Library', 'Developer', 'Xcode', 'UserData', 'x')
    const sdk = path.join(home, 'Library', 'Android', 'sdk', 'platform-tools', 'source.properties')
    for (const file of [device, xcodeData, sdk]) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, 'x')
    }
    const script = [device, xcodeData, sdk].map(tryRead).join('; ')
    const plain = await inSandbox(script, { home })
    expect(plain.stdout.trim().split('\n')).toEqual(['refused', 'read', 'refused'])
    const simulator = await inSandbox(script, { home, groups: ['ios-simulator'] })
    expect(simulator.stdout.trim().split('\n')).toEqual(['read', 'read', 'refused'])
    const android = await inSandbox(script, { home, groups: ['android-emulator'] })
    expect(android.stdout.trim().split('\n')).toEqual(['refused', 'read', 'read'])
  })

  test('only the ios-simulator group looks up CoreSimulator, and only android-emulator connects to adb and emulator ports, whatever the network level', async () => {
    const sandbox = createSandbox({ tedHome, env: () => process.env })
    const profile = async (extra: {
      network?: 'none' | 'localhost' | 'outbound'
      groups?: SandboxAccess[]
    }) => (await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), ...extra })).argv.join('\n')
    const coreSimulator = '(global-name-prefix "com.apple.CoreSimulator.")'
    const denyAdb = '(deny network-outbound (remote ip "localhost:5037"))'
    const denyLastEmulator = '(deny network-outbound (remote ip "localhost:5585"))'
    for (const network of ['localhost', 'outbound'] as const) {
      const closed = await profile({ network, groups: ['ios-xcode', 'network'] })
      expect(closed).not.toContain(coreSimulator)
      expect(closed).toContain(denyAdb)
      expect(closed).toContain(denyLastEmulator)
      const open = await profile({ network, groups: ['ios-simulator', 'android-emulator'] })
      expect(open).toContain(coreSimulator)
      expect(open).not.toContain(denyAdb)
      expect(open).not.toContain(denyLastEmulator)
    }
    const attempt = async (network: 'localhost' | 'outbound') => {
      const { argv, env } = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), network })
      const [command, ...args] = argv
      const { stdout } = await execFileAsync(
        command,
        [...args, [5037, 5555].map((port) => tryTcp('127.0.0.1', port)).join('; ')],
        { cwd: worktree, env: withSandboxEnv(process.env, env) },
      )
      return stdout.trim().split('\n')
    }
    expect(await attempt('localhost')).toEqual(['EPERM', 'EPERM'])
    expect(await attempt('outbound')).toEqual(['EPERM', 'EPERM'])
  })

  test('without a grant it reaches only loopback, none closes loopback too, and outbound or the network group lifts the IP rule', async () => {
    const { server, port } = await listenTcp()
    const sandbox = createSandbox({ tedHome, env: () => process.env })
    const wrap = (extra: {
      network?: 'none' | 'localhost' | 'outbound'
      groups?: SandboxAccess[]
    }) => sandbox.wrap(['/bin/sh', '-c'], { ...scope(), ...extra })
    const attempt = async (
      extra: { network?: 'none' | 'localhost' | 'outbound'; groups?: SandboxAccess[] },
      hosts: readonly string[],
    ) => {
      const { argv, env } = await wrap(extra)
      const [command, ...args] = argv
      const { stdout } = await execFileAsync(
        command,
        [...args, hosts.map((host) => tryTcp(host, port)).join('; ')],
        { cwd: worktree, env: withSandboxEnv(process.env, env) },
      )
      return stdout.trim().split('\n')
    }
    try {
      expect(await attempt({}, ['127.0.0.1', outsideAddress])).toEqual(['connected', 'EPERM'])
      expect(await attempt({ network: 'localhost' }, ['127.0.0.1', outsideAddress])).toEqual([
        'connected',
        'EPERM',
      ])
      expect(await attempt({ network: 'none' }, ['127.0.0.1', outsideAddress])).toEqual([
        'EPERM',
        'EPERM',
      ])
      expect(await attempt({ network: 'outbound' }, ['127.0.0.1'])).toEqual(['connected'])
      expect(await attempt({ network: 'none', groups: ['network'] }, ['127.0.0.1'])).toEqual([
        'connected',
      ])
      expect((await wrap({})).argv.join('\n')).toContain(denyIp)
      expect((await wrap({ network: 'outbound' })).argv.join('\n')).not.toContain(denyIp)
      expect((await wrap({ network: 'none', groups: ['network'] })).argv.join('\n')).not.toContain(
        denyIp,
      )
    } finally {
      server.close()
    }
  })

  test('only an outbound grant reaches mDNSResponder, so lookups can’t carry data out', async () => {
    const sandbox = createSandbox({ tedHome, env: () => process.env })
    const closed = await sandbox.wrap(['/bin/sh', '-c'], scope())
    const open = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), groups: ['network'] })
    expect(closed.argv.join('\n')).not.toContain('mDNSResponder')
    expect(open.argv.join('\n')).toContain('mDNSResponder')
    const result = await inSandbox(
      `'${process.execPath}' -e "require('dns').lookup('localhost', (error) => console.log(error ? 'unresolved' : 'resolved'))"`,
    )
    expect(result.stdout.trim()).toBe('resolved')
  })

  test('it reaches Unix sockets only in its own folders and the Library sockets its access names', async (context) => {
    const own = path.join(tmp, 'o.s')
    const listed = path.join(outside, 'listed.sock')
    const other = path.join(outside, 'other.sock')
    skipLongSockets(context, [own, listed, other])
    const servers = await Promise.all([own, listed, other].map(listen))
    try {
      const result = await inSandbox(
        [tryConnect(own), tryConnect(listed), tryConnect(other), 'echo resolved'].join('; '),
        {
          sockets: [
            { name: 'listed', path: listed },
            { name: 'other', path: other },
          ],
          groups: ['socket:listed'],
        },
      )
      expect(result.stdout.trim().split('\n')).toEqual([
        'connected',
        'connected',
        'refused',
        'resolved',
      ])
      const unasked = await inSandbox(tryConnect(listed), {
        sockets: [{ name: 'listed', path: listed }],
      })
      expect(unasked.stdout.trim()).toBe('refused')
    } finally {
      for (const server of servers) server.close()
    }
  })
})

describe.runIf(process.platform === 'linux')('the sandbox on Linux', () => {
  let userHome: string
  beforeEach(async (context) => {
    skipInsideTedSandbox(context)
    userHome = await mkdtemp('/var/tmp/ted-sandbox-user-')
    const secrets: [string, string][] = [
      ['.ssh', 'id_rsa'],
      ['.aws', 'credentials'],
      ['.config/gh', 'hosts.yml'],
    ]
    for (const [dir, file] of secrets) {
      await mkdir(path.join(userHome, dir), { recursive: true })
      await writeFile(path.join(userHome, dir, file), 'secret')
    }
  })

  afterEach(async () => {
    await rm(userHome, { recursive: true, force: true })
  })

  async function inBwrap(
    script: string,
    reads: string[] = [],
    options: {
      network?: 'none' | 'localhost' | 'outbound'
      groups?: SandboxAccess[]
      env?: Record<string, string>
    } = {},
  ) {
    const { env = {}, ...extra } = options
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ ...process.env, HOME: userHome, ...env }),
    })
    const wrapped = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), reads, ...extra })
    const [command, ...args] = wrapped.argv
    try {
      return await new Promise<string>((resolve, reject) => {
        let stdout = ''
        const child = spawn(command, [...args, script], {
          cwd: worktree,
          env: withSandboxEnv(process.env, wrapped.env),
          stdio: ['ignore', 'pipe', 'inherit', ...wrapped.fds],
        })
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
        })
        child.once('error', reject)
        child.once('close', () => resolve(stdout))
      })
    } finally {
      await wrapped.close()
    }
  }

  test('a sandboxed command can’t read files in HOME outside the allowed set', async () => {
    const output = await inBwrap(
      [
        tryRead(path.join(userHome, '.ssh', 'id_rsa')),
        tryRead(path.join(userHome, '.aws', 'credentials')),
        tryRead(path.join(userHome, '.config', 'gh', 'hosts.yml')),
        tryWrite(path.join(worktree, 'a.txt')),
        tryRead('/etc/passwd'),
      ].join('; '),
    )
    expect(output.split('\n').slice(0, 5)).toEqual([
      'refused',
      'refused',
      'refused',
      'wrote',
      'read',
    ])
  })

  test('a folder listed in sandbox_reads can be read, and nothing beside it', async () => {
    const output = await inBwrap(
      [
        tryRead(path.join(userHome, '.config', 'gh', 'hosts.yml')),
        tryRead(path.join(userHome, '.ssh', 'id_rsa')),
        tryWrite(path.join(userHome, '.config', 'gh', 'hosts.yml')),
      ].join('; '),
      ['~/.config/gh'],
    )
    expect(output.split('\n').slice(0, 3)).toEqual(['read', 'refused', 'refused'])
  })

  const probeApp = `
import { connect } from 'node:net'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
const [own, sibling, other, udp] = process.argv.slice(2).map(Number)
const tcp = (host, port) => new Promise((resolve) => {
  const socket = connect({ host, port })
  socket.setTimeout(3000, () => { socket.destroy(); resolve('timeout') })
  socket.once('connect', () => { socket.destroy(); resolve('open') })
  socket.once('error', (error) => resolve(error.code))
})
const greeting = (host, port) => new Promise((resolve) => {
  let data = ''
  const socket = connect({ host, port })
  socket.setTimeout(3000, () => { socket.destroy(); resolve('timeout') })
  socket.on('data', (chunk) => { data += chunk })
  socket.once('end', () => resolve(data === '' ? 'closed' : data))
  socket.once('error', (error) => resolve(error.code))
})
const datagram = (port) => new Promise((resolve) => {
  const socket = createSocket('udp4')
  const done = (result) => { clearTimeout(timer); socket.close(); resolve(result) }
  const timer = setTimeout(() => done('no reply'), 1500)
  socket.once('message', () => done('reply'))
  socket.once('error', (error) => done(error.code))
  socket.send('ping', port, '127.0.0.1')
})
const results = {
  outside: await tcp('192.0.2.1', 80),
  sibling: await greeting('127.0.0.1', sibling),
  other: await tcp('127.0.0.1', other),
  udp: await datagram(udp),
}
createServer((_, response) => response.end(JSON.stringify(results))).listen(own, '127.0.0.1')
`

  const siblingApp = `
import { createServer } from 'node:net'
createServer((socket) => socket.end('sibling')).listen(Number(process.argv[2]), '127.0.0.1')
`

  async function freePort() {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    await new Promise((resolve) => server.close(resolve))
    return port
  }

  async function hostPorts() {
    const other = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    const udp = createDgram('udp4')
    udp.on('message', (message, from) => udp.send(message, from.port, from.address))
    await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve))
    return {
      own: await freePort(),
      sibling: await freePort(),
      other: (other.address() as AddressInfo).port,
      udp: udp.address().port,
      close: async () => {
        udp.close()
        await new Promise((resolve) => other.close(resolve))
      },
    }
  }

  async function startApp(
    network: 'none' | 'localhost' | 'outbound',
    serves: ServedPorts,
    file: string,
    source: string,
    args: number[],
  ) {
    await writeFile(path.join(worktree, file), source)
    const sandbox = createSandbox({ tedHome, env: () => ({ ...process.env, HOME: userHome }) })
    const wrapped = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), network, serves })
    const [command, ...wrappedArgs] = wrapped.argv
    const child = spawn(
      command,
      [...wrappedArgs, `exec "${process.execPath}" ${file} ${args.join(' ')}`],
      {
        cwd: worktree,
        detached: true,
        env: withSandboxEnv(process.env, wrapped.env),
        stdio: ['ignore', 'inherit', 'inherit', ...wrapped.fds],
      },
    )
    const exited = new Promise((resolve) => child.once('close', resolve))
    await wrapped.close()
    return {
      stop: async () => {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
        await exited
      },
    }
  }

  async function answer(port: number): Promise<string> {
    for (let waited = 0; waited < 30_000; waited += 200) {
      const text = await fetch(`http://127.0.0.1:${port}/`).then(
        (response) => response.text(),
        () => undefined,
      )
      if (text !== undefined) return text
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    throw new Error(`nothing answered on port ${port}`)
  }

  async function greeted(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      let data = ''
      const socket = connect({ host: '127.0.0.1', port })
      socket.setTimeout(3000, () => {
        socket.destroy()
        resolve(false)
      })
      socket.on('data', (chunk: Buffer) => {
        data += chunk.toString('utf8')
      })
      socket.once('end', () => resolve(data === 'sibling'))
      socket.once('error', () => resolve(false))
    })
  }

  async function runApp(
    network: 'none' | 'localhost' | 'outbound',
    ports: Awaited<ReturnType<typeof hostPorts>>,
  ) {
    const sibling = await startApp(
      'localhost',
      { own: ports.sibling, reach: [ports.own] },
      'sibling.mjs',
      siblingApp,
      [ports.sibling],
    )
    try {
      for (let waited = 0; !(await greeted(ports.sibling)); waited += 200) {
        if (waited >= 30_000) throw new Error('the sibling App never answered on its port')
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      const probe = await startApp(
        network,
        { own: ports.own, reach: [ports.sibling] },
        'app.mjs',
        probeApp,
        [ports.own, ports.sibling, ports.other, ports.udp],
      )
      try {
        return JSON.parse(await answer(ports.own)) as Record<string, string>
      } finally {
        await probe.stop()
      }
    } finally {
      await sibling.stop()
    }
  }

  test('an App at localhost serves its port to the host and reaches only its sibling Apps', async () => {
    const ports = await hostPorts()
    try {
      const results = await runApp('localhost', ports)
      expect(results.outside).toBe('ENETUNREACH')
      expect(results.sibling).toBe('sibling')
      expect(results.other).toBe('ECONNREFUSED')
      expect(results.udp).not.toBe('reply')
    } finally {
      await ports.close()
    }
  })

  test('an App at none serves its port to the host and reaches nothing else', async () => {
    const ports = await hostPorts()
    try {
      const results = await runApp('none', ports)
      expect(results.outside).toBe('ENETUNREACH')
      expect(results.sibling).toBe('ECONNREFUSED')
      expect(results.other).toBe('ECONNREFUSED')
      expect(results.udp).not.toBe('reply')
    } finally {
      await ports.close()
    }
  })

  test('an App at outbound serves its port and reaches outside addresses and its sibling Apps, but no other port on host loopback', async () => {
    const ports = await hostPorts()
    try {
      const results = await runApp('outbound', ports)
      expect(results.outside).not.toBe('ENETUNREACH')
      expect(results.sibling).toBe('sibling')
      expect(results.other).toBe('ECONNREFUSED')
      expect(results.udp).not.toBe('reply')
    } finally {
      await ports.close()
    }
  })

  test('without android-emulator, a command can’t reach adb on 127.0.0.1:5037 at any network level; with it, it can', async () => {
    const adb = createServer((connection) => connection.end())
    await new Promise<void>((resolve) => {
      adb.once('error', () => resolve())
      adb.listen(5037, '127.0.0.1', () => resolve())
    })
    try {
      const levels = [
        {},
        { network: 'none' },
        { network: 'outbound' },
        { groups: ['network'] },
      ] satisfies Parameters<typeof inBwrap>[2][]
      for (const level of levels) {
        const output = await inBwrap(tryTcp('127.0.0.1', 5037), [], level)
        expect(output.trim()).toBe('ECONNREFUSED')
      }
      for (const network of ['localhost', 'outbound'] as const) {
        const output = await inBwrap(tryTcp('127.0.0.1', 5037), [], {
          network,
          groups: ['android-emulator'],
        })
        expect(output.trim()).toBe('connected')
      }
    } finally {
      await new Promise((resolve) => adb.close(resolve))
    }
  })

  test('an Android SDK inside a folder in the read set stays hidden without android-emulator', async () => {
    const tools = path.join(userHome, 'tools')
    const sdk = path.join(tools, 'android-sdk')
    await mkdir(sdk, { recursive: true })
    await writeFile(path.join(sdk, 'source.properties'), 'sdk')
    await writeFile(path.join(tools, 'other'), 'other')
    const script = [
      tryRead(path.join(sdk, 'source.properties')),
      tryRead(path.join(tools, 'other')),
    ].join('; ')
    const env = { ANDROID_HOME: sdk }
    const plain = await inBwrap(script, ['~/tools'], { env })
    expect(plain.trim().split('\n')).toEqual(['refused', 'read'])
    const android = await inBwrap(script, ['~/tools'], { env, groups: ['android-emulator'] })
    expect(android.trim().split('\n')).toEqual(['read', 'read'])
  })

  test('when pasta fails, the App’s command never runs and the output says why', async () => {
    const pasta = path.join(outside, 'pasta')
    await writeFile(pasta, '#!/bin/sh\necho "no namespace for you" >&2\nexit 3\n', { mode: 0o755 })
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ ...process.env, HOME: userHome }),
      pasta,
    })
    const wrapped = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      serves: { own: 4100, reach: [] },
    })
    const [command, ...args] = wrapped.argv
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      let stderr = ''
      const child = spawn(command, [...args, `touch ${path.join(worktree, 'ran')}`], {
        cwd: worktree,
        env: withSandboxEnv(process.env, wrapped.env),
        stdio: ['ignore', 'ignore', 'pipe', ...wrapped.fds],
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.once('close', (code) => resolve({ code, stderr }))
    })
    await wrapped.close()
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain(
      'Ted couldn’t forward the App’s ports into its sandbox: no namespace for you',
    )
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await expect(stat(path.join(worktree, 'ran'))).rejects.toThrow()
  })

  test('an App stopped before its ports are forwarded never runs its command', async () => {
    const pasta = path.join(outside, 'pasta')
    await writeFile(pasta, "#!/bin/sh\ntrap '' TERM\nsleep 3\n", { mode: 0o755 })
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ ...process.env, HOME: userHome }),
      pasta,
    })
    const wrapped = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      serves: { own: 4100, reach: [] },
    })
    const [command, ...args] = wrapped.argv
    const child = spawn(command, [...args, `touch ${path.join(worktree, 'ran')}`], {
      cwd: worktree,
      detached: true,
      env: withSandboxEnv(process.env, wrapped.env),
      stdio: ['ignore', 'ignore', 'ignore', ...wrapped.fds],
    })
    const exited = new Promise((resolve) => child.once('close', resolve))
    await wrapped.close()
    await new Promise((resolve) => setTimeout(resolve, 500))
    if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM')
    await exited
    await new Promise((resolve) => setTimeout(resolve, 3500))
    await expect(stat(path.join(worktree, 'ran'))).rejects.toThrow()
  })
})

describe('the folders a sandbox opens', () => {
  test('masks relocated storage and binds only the current Task cache', async () => {
    const pending = await openStorageLocations(tedHome)
    await pending.request({ kind: 'backups', parent: outside })
    const movedBackups = await openStorageLocations(tedHome)
    await movedBackups.request({ kind: 'sandbox-caches', parent: outside })
    const storageLocations = await openStorageLocations(tedHome)
    const sandbox = createSandbox({
      tedHome,
      storageLocations,
      env: () => process.env,
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
      bindFds: true,
    })
    const parent = await realpath(outside)
    const caches = path.join(parent, 'Ted Sandbox Caches')
    const own = path.join(caches, 'tasks', 'NB-1', 'cache')
    const { argv, env, close } = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), cache: own })
    try {
      const backups = path.join(parent, 'Ted Backups')
      expect(env.XDG_CACHE_HOME).toBe(own)
      const args = argv.join(' ')
      expect(args).toContain(`--tmpfs ${backups}`)
      expect(args).toContain(`--tmpfs ${caches}`)
      expect(args).toMatch(/--bind-fd \d+ .*Ted Sandbox Caches\/tasks\/NB-1\/cache/)
      expect(argv.filter((arg) => arg.startsWith(caches))).toEqual([caches, own])
    } finally {
      await close()
    }
  })

  test('a worktree swapped for a link to somewhere else is refused', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => process.env,
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    await rename(worktree, `${worktree}.bak`)
    await symlink(tedHome, worktree)
    await expect(sandbox.wrap(['/bin/sh', '-c'], scope())).rejects.toThrow(/isn’t a plain folder/)
  })

  test('on Linux, shared-tmp changes nothing, because /tmp is already the command’s own temp folder', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => process.env,
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
      bindFds: true,
    })
    const plain = await sandbox.wrap(['/bin/sh', '-c'], scope())
    const shared = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), groups: ['shared-tmp'] })
    await Promise.all([plain.close(), shared.close()])
    expect(shared.argv).toEqual(plain.argv)
    expect(shared.argv.join(' ')).toContain('--bind-fd 3 /tmp')
  })

  test('only a scope that names the Factory’s folder and has factory-cache opens it', async () => {
    const factoryCache = path.join(tedHome, 'factory-cache', 'factory-1')
    const opened = path.join(await realpath(tedHome), 'factory-cache', 'factory-1')
    const platforms: NodeJS.Platform[] =
      process.platform === 'darwin' ? ['linux', 'darwin'] : ['linux']
    for (const platform of platforms) {
      const sandbox = createSandbox({
        tedHome,
        env: () => process.env,
        platform,
        program: '/usr/bin/true',
        unixSockets: async () => '',
      })
      const wrap = (extra: { factoryCache?: string; groups?: SandboxAccess[] }) =>
        sandbox.wrap(['/bin/sh', '-c'], { ...scope(), ...extra })
      const ungranted = await wrap({ factoryCache })
      const unnamed = await wrap({ groups: ['factory-cache'] })
      const granted = await wrap({ factoryCache, groups: ['factory-cache'] })
      await Promise.all([ungranted, unnamed, granted].map((wrapped) => wrapped.close()))
      for (const closed of [ungranted, unnamed]) {
        expect(closed.env.TED_FACTORY_CACHE).toBeUndefined()
        expect(closed.argv.join(' ')).not.toContain(opened)
      }
      expect(granted.env.TED_FACTORY_CACHE).toBe(opened)
      expect(granted.argv.join(' ')).toContain(opened)
    }
  })

  test('two starts at once both make it past the new Task cache', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => process.env,
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const both = await Promise.all([1, 2].map(() => sandbox.wrap(['/bin/sh', '-c'], scope())))
    expect(both).toHaveLength(2)
  })

  test('no open folder sits inside another writable one', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => process.env,
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const taskFolder = path.dirname(worktree)
    await expect(
      sandbox.wrap(['/bin/sh', '-c'], { ...scope(), writable: [taskFolder, worktree] }),
    ).rejects.toThrow(/sits inside/)
    await expect(
      sandbox.wrap(['/bin/sh', '-c'], { ...scope(), cache: path.join(worktree, 'cache') }),
    ).rejects.toThrow(/sits inside/)
  })

  test('a folder outside TED_HOME is refused', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => process.env,
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    await expect(
      sandbox.wrap(['/bin/sh', '-c'], { ...scope(), writable: [outside] }),
    ).rejects.toThrow(/isn’t inside Ted’s folder/)
  })

  test('on Linux, TED_HOME is hidden and only the Task’s folders come back', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin' }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const { argv } = await sandbox.wrap(['/bin/sh', '-c'], scope())
    const home = await realpath(tedHome)
    const real = await realpath(worktree)
    expect(argv.join(' ')).toContain(`--tmpfs ${home}`)
    expect(argv.join(' ')).toContain(`--ro-bind ${await realpath(clone)}`)
    expect(argv.join(' ')).toContain(`--bind ${real} ${real}`)
    expect(argv.indexOf(home)).toBeLessThan(argv.indexOf(real))
  })

  test('on Linux, bwrap mounts the base read set and sandbox_reads, never the host root', async () => {
    const userHome = await mkdtemp(path.join(outside, 'home-'))
    for (const dir of ['.nvm', '.ssh', '.config/gh', 'Documents/notes']) {
      await mkdir(path.join(userHome, dir), { recursive: true })
    }
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin', HOME: userHome }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const realHome = await realpath(userHome)
    const { argv } = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      reads: ['~/.config/gh', '~/Documents/notes'],
    })
    const pairs = argv.flatMap((arg, i) =>
      arg === '--ro-bind' ? [`${argv[i + 1]} ${argv[i + 2]}`] : [],
    )
    expect(pairs).not.toContain('/ /')
    expect(pairs).toContain('/usr /usr')
    expect(pairs).toContain(`${path.join(realHome, '.nvm')} ${path.join(realHome, '.nvm')}`)
    expect(pairs).toContain(
      `${path.join(realHome, '.config/gh')} ${path.join(realHome, '.config/gh')}`,
    )
    const joined = argv.join(' ')
    expect(joined).not.toContain(path.join(realHome, '.ssh'))
    expect(joined).not.toContain(path.join(realHome, 'Documents'))
    expect(argv.lastIndexOf(path.join(realHome, '.nvm'))).toBeLessThan(argv.indexOf('--dev'))
    expect(argv.indexOf(path.join(realHome, '.config/gh'))).toBeLessThan(
      argv.lastIndexOf(await realpath(tedHome)),
    )
  })

  test('on Linux, a chain of linked folders in the read set is linked straight to where it really is', async () => {
    const tools = path.join(outside, 'versions', 'v1')
    await mkdir(tools, { recursive: true })
    await symlink('v1', path.join(outside, 'versions', 'current'))
    await symlink('versions/current', path.join(outside, 'tools'))
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: `/usr/bin:${path.join(outside, 'tools')}` }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const { argv } = await sandbox.wrap(['/bin/sh', '-c'], scope())
    const realTools = await realpath(tools)
    const after = (flag: string) =>
      argv.flatMap((arg, i) => (arg === flag ? [`${argv[i + 1]} ${argv[i + 2]}`] : []))
    expect(after('--ro-bind')).toContain(`${realTools} ${realTools}`)
    expect(after('--symlink')).toContain(`${realTools} ${path.join(outside, 'tools')}`)
  })

  test('on Linux, a sandbox_reads entry that leads into TED_HOME through a link isn’t mounted', async () => {
    const userHome = await mkdtemp(path.join(outside, 'home-'))
    await mkdir(path.join(userHome, '.config'))
    await symlink(tedHome, path.join(userHome, '.config', 'ted-alias'))
    await writeFile(path.join(tedHome, 'credentials'), 'secret')
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin', HOME: userHome }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const { argv } = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      reads: ['~/.config/ted-alias/credentials', '~/.config/ted-alias'],
    })
    const joined = argv.join(' ')
    expect(joined).not.toContain('ted-alias')
    expect(joined).not.toContain(path.join(await realpath(tedHome), 'credentials'))
  })

  test('on Linux, a sandbox_reads entry reached through a link is only a link, so a TED_HOME inside it stays hidden', async () => {
    const holder = path.join(outside, 'holder')
    await mkdir(path.join(holder, 'inner'), { recursive: true })
    await rm(tedHome, { recursive: true, force: true })
    await makeHome(path.join(holder, 'inner'))
    const userHome = await mkdtemp(path.join(outside, 'home-'))
    await symlink(holder, path.join(userHome, 'x'))
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin', HOME: userHome }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const { argv } = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), reads: ['~/x/inner'] })
    const realInner = await realpath(path.join(holder, 'inner'))
    const alias = path.join(userHome, 'x', 'inner')
    const after = (flag: string) =>
      argv.flatMap((arg, i) => (arg === flag ? [`${argv[i + 1]} ${argv[i + 2]}`] : []))
    expect(after('--ro-bind')).toContain(`${realInner} ${realInner}`)
    expect(after('--ro-bind').some((pair) => pair.endsWith(` ${alias}`))).toBe(false)
    expect(after('--symlink')).toContain(`${realInner} ${alias}`)
    expect(argv.lastIndexOf(await realpath(tedHome))).toBeGreaterThan(argv.indexOf(realInner))
  })

  test('on Linux, every command but android-emulator’s at outbound gets its own network, and pasta forwards ports and, at outbound, the internet', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin' }),
      platform: 'linux',
      program: '/usr/bin/true',
      pasta: '/usr/bin/pasta',
      unshare: '/usr/bin/unshare',
      unixSockets: async () => '',
    })
    const wrap = async (extra: {
      network?: 'none' | 'localhost' | 'outbound'
      serves?: ServedPorts
      groups?: SandboxAccess[]
    }) => (await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), ...extra })).argv
    const ownNetwork = async (extra: Parameters<typeof wrap>[0]) => {
      const argv = await wrap(extra)
      return argv.includes('--unshare-net') || argv.includes('--net')
    }
    expect(await ownNetwork({})).toBe(true)
    expect(await ownNetwork({ network: 'none' })).toBe(true)
    expect(await ownNetwork({ network: 'outbound' })).toBe(true)
    expect(await ownNetwork({ groups: ['network'] })).toBe(true)
    expect(await ownNetwork({ network: 'outbound', groups: ['android-emulator'] })).toBe(false)
    expect(await ownNetwork({ serves: { own: 4100, reach: [4101] } })).toBe(true)

    const pastaArgs = (argv: string[]) => {
      const at = argv.indexOf('/usr/bin/pasta')
      return at < 0 ? undefined : argv.slice(at + 2, argv.indexOf('--', at))
    }
    const forwarding = [
      '-q',
      '--host-lo-to-ns-lo',
      '-t',
      '127.0.0.1/4100',
      '-T',
      '4101,4102',
      '-u',
      'none',
      '-U',
      'none',
    ]
    const app = await wrap({ serves: { own: 4100, reach: [4101, 4100, 4102, 4101] } })
    expect(app.slice(0, 2)).toEqual(['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1'])
    expect(pastaArgs(app)).toEqual(forwarding)
    const launched = app.slice(app.indexOf('--', app.indexOf('/usr/bin/pasta')) + 1)
    expect(launched.slice(0, 11)).toEqual([
      '/usr/bin/unshare',
      '--user',
      '--map-root-user',
      '--net',
      '--',
      '/usr/bin/true',
      '--unshare-user',
      '--uid',
      String(process.getuid?.() ?? 0),
      '--gid',
      String(process.getgid?.() ?? 0),
    ])
    expect(launched).not.toContain('--unshare-net')
    expect(launched.slice(-2)).toEqual(['/bin/sh', '-c'])
    expect(
      pastaArgs(await wrap({ network: 'none', serves: { own: 4100, reach: [4101] } })),
    ).toEqual(forwarding.with(5, 'none'))
    expect(pastaArgs(await wrap({ serves: { reach: [4101] } }))).toEqual(
      forwarding.with(3, 'none').with(5, '4101'),
    )
    const portless = await wrap({ serves: { reach: [] } })
    expect(pastaArgs(portless)).toBeUndefined()
    expect(portless[0]).toBe('/usr/bin/true')
    expect(portless).toContain('--unshare-net')
    const withInternet = ['--config-net', '--no-map-gw', '--dns-forward', '169.254.1.1']
    const outbound = await wrap({ network: 'outbound', serves: { own: 4100, reach: [4101] } })
    expect(pastaArgs(outbound)).toEqual(forwarding.toSpliced(2, 0, ...withInternet).with(9, '4101'))
    expect(outbound).not.toContain('--unshare-net')
    expect(pastaArgs(await wrap({ network: 'outbound' }))).toEqual(
      forwarding
        .toSpliced(2, 0, ...withInternet)
        .with(7, 'none')
        .with(9, 'none'),
    )
    const adbOutbound = await wrap({ network: 'outbound', groups: ['android-emulator'] })
    expect(pastaArgs(adbOutbound)).toBeUndefined()
    expect(adbOutbound).not.toContain('--unshare-net')
    const adb = await wrap({ groups: ['android-emulator'] })
    expect(pastaArgs(adb)).toEqual(forwarding.with(3, 'none').with(5, '5037,5554-5585'))
    expect(pastaArgs(await wrap({ network: 'none', groups: ['android-emulator'] }))).toBeUndefined()
    expect(await ownNetwork({ network: 'none', groups: ['android-emulator'] })).toBe(true)
  })

  test('on Linux, an App with a port or an outbound command is refused when pasta or unshare isn’t installed', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: outside }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    await expect(
      sandbox.wrap(['/bin/sh', '-c'], { ...scope(), serves: { own: 4100, reach: [] } }),
    ).rejects.toThrow(
      new SandboxUnavailable(
        'pasta isn’t installed, so Ted can’t give this sandboxed command a network of its own. Install the passt package.',
      ),
    )
    await expect(
      sandbox.wrap(['/bin/sh', '-c'], { ...scope(), network: 'outbound' }),
    ).rejects.toThrow(SandboxUnavailable)
    const adb = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      network: 'outbound',
      groups: ['android-emulator'],
    })
    expect(adb.argv[0]).toBe('/usr/bin/true')
    const plain = await sandbox.wrap(['/bin/sh', '-c'], scope())
    expect(plain.argv[0]).toBe('/usr/bin/true')
    const withPasta = createSandbox({
      tedHome,
      env: () => ({ PATH: outside }),
      platform: 'linux',
      program: '/usr/bin/true',
      pasta: '/usr/bin/pasta',
      unixSockets: async () => '',
    })
    await expect(
      withPasta.wrap(['/bin/sh', '-c'], { ...scope(), serves: { own: 4100, reach: [] } }),
    ).rejects.toThrow(
      new SandboxUnavailable(
        'unshare isn’t installed, so Ted can’t give this sandboxed command a network of its own. Install the util-linux package.',
      ),
    )
  })

  test('on Linux, an outbound command gets a resolv.conf naming pasta’s DNS address', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin' }),
      platform: 'linux',
      program: '/usr/bin/true',
      pasta: '/usr/bin/pasta',
      unshare: '/usr/bin/unshare',
      unixSockets: async () => '',
    })
    const { argv } = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), network: 'outbound' })
    const resolv = path.join(await realpath(tedHome), 'sandbox', 'resolv.conf')
    const dest = await realpath('/etc/resolv.conf').catch(() => '/etc/resolv.conf')
    expect(argv.join(' ')).toContain(`--ro-bind ${resolv} ${dest}`)
    expect(await readFile(resolv, 'utf8')).toBe('nameserver 169.254.1.1\n')
    const app = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      serves: { own: 4100, reach: [] },
    })
    expect(app.argv).not.toContain(resolv)
  })

  test('on Linux, an Android SDK under a folder mounted whole gets an empty folder over it unless the command has android-emulator', async () => {
    const opt = await mkdtemp(path.join(outside, 'opt-'))
    const sdk = path.join(opt, 'android-sdk')
    await mkdir(sdk)
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin', ANDROID_HOME: sdk }),
      platform: 'linux',
      program: '/usr/bin/true',
      pasta: '/usr/bin/pasta',
      unshare: '/usr/bin/unshare',
      unixSockets: async () => '',
    })
    const realOpt = await realpath(opt)
    const realSdk = await realpath(sdk)
    const plain = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), reads: [opt] })
    expect(plain.argv.join(' ')).toContain(`--ro-bind ${realOpt} ${realOpt}`)
    expect(plain.argv.join(' ')).toContain(`--tmpfs ${realSdk}`)
    expect(plain.argv.indexOf(realSdk)).toBeGreaterThan(plain.argv.indexOf(realOpt))
    const android = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      reads: [opt],
      groups: ['android-emulator'],
    })
    expect(android.argv.join(' ')).not.toContain(`--tmpfs ${realSdk}`)
  })

  test('on Linux, only android-emulator mounts the Android SDK, even when a folder in it is on PATH', async () => {
    const userHome = await mkdtemp(path.join(outside, 'home-'))
    const tools = path.join(userHome, 'Library', 'Android', 'sdk', 'platform-tools')
    await mkdir(tools, { recursive: true })
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: `/usr/bin:/bin:${tools}`, HOME: userHome }),
      platform: 'linux',
      program: '/usr/bin/true',
      pasta: '/usr/bin/pasta',
      unshare: '/usr/bin/unshare',
      unixSockets: async () => '',
    })
    const sdk = path.join(await realpath(userHome), 'Library', 'Android', 'sdk')
    const plain = (await sandbox.wrap(['/bin/sh', '-c'], scope())).argv.join(' ')
    expect(plain).not.toContain(sdk)
    const android = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      groups: ['android-emulator'],
    })
    expect(android.argv.join(' ')).toContain(`${sdk} ${sdk}`)
  })

  test('on Linux, a scope that hides protected folders covers each one that exists in HOME', async () => {
    const userHome = await mkdtemp(path.join(outside, 'home-'))
    await mkdir(path.join(userHome, 'Documents'))
    await mkdir(path.join(userHome, 'Library', 'Mail'), { recursive: true })
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin', HOME: userHome }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const realHome = await realpath(userHome)
    const plain = (await sandbox.wrap(['/bin/sh', '-c'], scope())).argv.join(' ')
    expect(plain).not.toContain(path.join(realHome, 'Documents'))
    const { argv } = await sandbox.wrap(['/bin/sh', '-c'], { ...scope(), hideProtected: true })
    const joined = argv.join(' ')
    expect(joined).toContain(`--tmpfs ${path.join(realHome, 'Documents')}`)
    expect(joined).toContain(`--tmpfs ${path.join(realHome, 'Library', 'Mail')}`)
    expect(joined).not.toContain(path.join(realHome, 'Downloads'))
  })

  test.skipIf(tmpdir().startsWith('/tmp'))(
    'on Linux, sockets outside the Task are covered and listed ones stay open',
    async (context) => {
      const runtime = path.join(outside, 'run')
      await mkdir(runtime)
      const listed = path.join(outside, 'listed.sock')
      const listedInRuntime = path.join(runtime, 'agent.sock')
      const other = path.join(outside, 'other.sock')
      const inClone = path.join(clone, 'c.s')
      const own = path.join(worktree, 'o.s')
      const sockets = [listed, listedInRuntime, other, inClone, own]
      skipLongSockets(context, sockets)
      const servers = await Promise.all(sockets.map(listen))
      try {
        const names = [
          listed,
          listedInRuntime,
          `${outside}//./other.sock`,
          inClone,
          own,
          path.join(outside, 'gone.sock'),
          '@abstract',
          'relative.sock',
        ]
        const table = [
          'Num       RefCount Protocol Flags    Type St Inode Path',
          ...names.map(
            (socket, i) =>
              `0000000000000000: 00000002 00000000 00010000 0001 01 ${1000 + i} ${socket}`,
          ),
        ].join('\n')
        const sandbox = createSandbox({
          tedHome,
          env: () => ({ PATH: '/usr/bin:/bin', HOME: outside, XDG_RUNTIME_DIR: runtime }),
          platform: 'linux',
          program: '/usr/bin/true',
          unixSockets: async () => table,
        })
        const { argv } = await sandbox.wrap(['/bin/sh', '-c'], {
          ...scope(),
          sockets: [
            { name: 'listed', path: '~/listed.sock' },
            { name: 'agent', path: '~/run/agent.sock' },
            { name: 'other', path: '~/other.sock' },
          ],
          groups: ['socket:listed', 'socket:agent'],
        })
        const after = (flag: string, source?: string) =>
          argv.flatMap((arg, i) =>
            arg === flag && (source === undefined || argv[i + 1] === source) ? [argv[i + 2]] : [],
          )
        expect(after('--ro-bind', '/dev/null')).toEqual([
          await realpath(other),
          await realpath(inClone),
        ])
        const restored = await realpath(listedInRuntime)
        expect(after('--ro-bind', restored)).toEqual([restored])
        expect(argv.indexOf(restored)).toBeGreaterThan(argv.lastIndexOf('--tmpfs'))
        expect(argv.lastIndexOf('/dev/null')).toBeGreaterThan(argv.indexOf(await realpath(clone)))
      } finally {
        for (const server of servers) server.close()
      }
    },
  )

  test('on Linux, a sandbox that can’t list the machine’s sockets is a problem and refuses to run', async () => {
    let readable = true
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin' }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => {
        if (!readable) throw new Error('EACCES')
        return ''
      },
    })
    expect(await sandbox.problem()).toBeUndefined()
    readable = false
    expect(await sandbox.problem()).toMatch(/couldn’t list this machine’s Unix sockets/)
    await expect(sandbox.wrap(['/bin/sh', '-c'], scope())).rejects.toThrow(
      /couldn’t list this machine’s Unix sockets/,
    )
  })

  test('on Linux, a socket named through a linked folder and .. is covered where it really is', async (context) => {
    const service = path.join(clone, 's')
    skipLongSockets(context, [path.join(service, 'c.s')])
    await mkdir(path.join(service, 'n'), { recursive: true })
    await symlink(path.join(service, 'n'), path.join(clone, 'l'))
    const server = await listen(path.join(service, 'c.s'))
    try {
      const sandbox = createSandbox({
        tedHome,
        env: () => ({ PATH: '/usr/bin:/bin' }),
        platform: 'linux',
        program: '/usr/bin/true',
        unixSockets: async () =>
          `Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 1000 ${clone}/l/../c.s`,
      })
      const { argv } = await sandbox.wrap(['/bin/sh', '-c'], scope())
      expect(argv[argv.lastIndexOf('/dev/null') + 1]).toBe(
        await realpath(path.join(service, 'c.s')),
      )
    } finally {
      server.close()
    }
  })

  test('on Linux, a socket in a clone is covered even when TED_HOME sits in the runtime folder', async (context) => {
    const inClone = path.join(clone, 'c.s')
    skipLongSockets(context, [inClone])
    const server = await listen(inClone)
    try {
      const sandbox = createSandbox({
        tedHome,
        env: () => ({ PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: path.dirname(tedHome) }),
        platform: 'linux',
        program: '/usr/bin/true',
        unixSockets: async () =>
          `Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 1000 ${inClone}`,
      })
      const { argv } = await sandbox.wrap(['/bin/sh', '-c'], scope())
      expect(argv[argv.lastIndexOf('/dev/null') + 1]).toBe(await realpath(inClone))
    } finally {
      server.close()
    }
  })

  test('on Linux with --bind-fd, bwrap gets each folder as an open descriptor', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin' }),
      platform: 'linux',
      program: '/usr/bin/true',
      bindFds: true,
      unixSockets: async () => '',
    })
    const wrapped = await sandbox.wrap(['/bin/sh', '-c'], scope())
    try {
      const real = await realpath(worktree)
      const line = wrapped.argv.join(' ')
      expect(wrapped.fds).toHaveLength(5)
      expect(line).toContain('--bind-fd 3 /tmp')
      expect(line).toContain(`--ro-bind-fd 4 ${await realpath(clone)}`)
      expect(line).toContain(`--bind-fd 5 ${real}`)
      expect(line).not.toContain(`--bind ${real}`)
    } finally {
      await wrapped.close()
    }
  })

  test('unixSocketPaths reads bound paths from /proc/net/unix and skips abstract ones', () => {
    expect(
      unixSocketPaths(
        [
          'Num       RefCount Protocol Flags    Type St Inode Path',
          '0000000000000000: 00000002 00000000 00010000 0001 01 20 /run/docker.sock',
          '0000000000000000: 00000002 00000000 00010000 0001 01 21 @/tmp/.X11-unix/X0',
          '0000000000000000: 00000003 00000000 00000000 0001 03 22',
          '0000000000000000: 00000002 00000000 00010000 0001 01 23 /home/a b/agent.sock',
          '0000000000000000: 00000002 00000000 00010000 0001 01 24 /home/u/svc//./c.sock',
          '0000000000000000: 00000002 00000000 00010000 0001 01 25 relative.sock',
        ].join('\n'),
      ),
    ).toEqual(['/run/docker.sock', '/home/a b/agent.sock', '/home/u/svc//./c.sock'])
  })
})

describe('the environment a sandbox gives', () => {
  test('the JVM’s temp folder is the sandbox’s own, after any JAVA_TOOL_OPTIONS already set', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin', JAVA_TOOL_OPTIONS: '-Xmx1g' }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const { env } = await sandbox.wrap(['/bin/sh', '-c'], scope())
    const own = `-Djava.io.tmpdir="${env.TMPDIR}"`
    expect(env.JAVA_TOOL_OPTIONS).toBe(own)
    expect(withSandboxEnv({ JAVA_TOOL_OPTIONS: '-Xmx1g' }, env).JAVA_TOOL_OPTIONS).toBe(
      `-Xmx1g ${own}`,
    )
    expect(withSandboxEnv({ JAVA_TOOL_OPTIONS: ' ' }, env).JAVA_TOOL_OPTIONS).toBe(own)
    expect(withSandboxEnv({}, env).JAVA_TOOL_OPTIONS).toBe(own)
    expect(withSandboxEnv({ JAVA_TOOL_OPTIONS: '-Xmx1g' }, {}).JAVA_TOOL_OPTIONS).toBe('-Xmx1g')
  })

  test('a socket name the Library doesn’t define is reported, and Electron is marked only with its group', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: '/usr/bin:/bin' }),
      platform: 'linux',
      program: '/usr/bin/true',
      unixSockets: async () => '',
    })
    const wrapped = await sandbox.wrap(['/bin/sh', '-c'], {
      ...scope(),
      sockets: [{ name: 'db', path: '/var/run/db.sock' }],
      groups: ['socket:db', 'socket:docker', 'electron'],
    })
    expect(wrapped.missingSockets).toEqual(['docker'])
    expect(wrapped.env.TED_SANDBOX_ELECTRON).toBe('1')
    const plain = await sandbox.wrap(['/bin/sh', '-c'], scope())
    expect(plain.missingSockets).toEqual([])
    expect(plain.env.TED_SANDBOX_ELECTRON).toBeUndefined()
  })
})

describe('a missing sandbox', () => {
  test('is a problem, and wrapping refuses instead of running unsandboxed', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => process.env,
      program: path.join(outside, 'no-such-sandbox'),
    })
    expect(await sandbox.problem()).toMatch(/can’t sandbox checks and Apps/)
    await expect(sandbox.wrap(['/bin/sh', '-c'], scope())).rejects.toThrow(SandboxUnavailable)
  })

  test('bwrap missing from PATH on Linux names the package to install', async () => {
    const sandbox = createSandbox({
      tedHome,
      env: () => ({ PATH: outside }),
      platform: 'linux',
    })
    expect(await sandbox.problem()).toMatch(/bubblewrap/)
  })
})
