import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { escapeRegex, inside, overlaps, real } from './sandbox-paths.ts'

export interface XcodeSearch {
  env: NodeJS.ProcessEnv
  perUserTemp: string | undefined
  userCache: () => Promise<string | undefined>
  tedHome: string
  externalStorage: readonly string[]
  own: readonly string[]
  volumeSaves?: (dir: string, userTemp: string) => Promise<string | undefined>
}

export interface XcodeFolders {
  saves: string[]
  userTemp?: string
  manifestLogs?: string
  moduleCache?: string
  unlisted: string[]
}

type Base = 'saves' | 'temp' | 'manifests' | 'modules'

interface Place {
  base: Base
  path: string
  end: string
  folder?: true
  rules: (pattern: string, base: string, pipeMode: number | undefined) => string[]
}

const ownTemp = 'file-read-data file-read-xattr file-write*'
const chars = (set: string, count: number) => `[${set}]`.repeat(count)
const uuid = [8, 4, 4, 4, 12].map((count) => chars('0-9A-F', count)).join('-')
const resultBundle = `ResultBundle_${[
  [4, 2, 2],
  [2, 2, 4],
]
  .map((part) => part.map((count) => chars('0-9', count)).join('-'))
  .join('_')}\\.xcresult`
const xcodeSavers =
  'xcodebuild|SWBBuildService|XCBBuildService|actool|ibtool|ibtoold|swift-build|swift-run|swift-test'

const anyKind = (pattern: string) => [`(allow ${ownTemp} (regex #"${pattern}"))`]

const noLinks =
  (...types: string[]) =>
  (pattern: string) => [
    `(allow ${ownTemp} (require-all (regex #"${pattern}") (require-any ${types.map((type) => `(vnode-type ${type})`).join(' ')})))`,
    `(deny file-link (regex #"${pattern}"))`,
  ]

// The user's own ibtoold pipes are named in its arguments, which a sandboxed command can read. Sandboxed commands
// run with others-execute masked, so only items with exactly the mode that umask gives are writable.
function ownPipes(pattern: string, mode: number): string[] {
  const types = '(require-any (vnode-type DIRECTORY) (vnode-type FIFO))'
  const bits = [0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001]
  const exact = [
    `(file-mode #o${mode.toString(8).padStart(4, '0')})`,
    ...bits.flatMap((bit) =>
      (mode & bit) === 0 ? [`(require-not (file-mode #o${bit.toString(8).padStart(4, '0')}))`] : [],
    ),
  ].join(' ')
  return [
    `(allow file-read-data file-read-xattr (require-all (regex #"${pattern}") ${types}))`,
    `(allow file-write-create (require-all (regex #"${pattern}") ${types}))`,
    `(allow file-write* (require-all (regex #"${pattern}") ${types} ${exact}))`,
    `(deny file-link (regex #"${pattern}"))`,
  ]
}

// Seatbelt regexes have no {n} repeat, so the random characters are written out.
const places: readonly Place[] = [
  { base: 'saves', path: `/NSIRD_(${xcodeSavers})_`, end: '', rules: anyKind },
  // SwiftPM and Swift Build mkdtemp in the per-user temp folder, ignoring TMPDIR.
  {
    base: 'temp',
    path: `/TemporaryDirectory\\.${chars('A-Za-z0-9', 6)}`,
    end: '(/|$)',
    folder: true,
    rules: anyKind,
  },
  {
    base: 'temp',
    path: `/swbuild\\.tmp\\.${chars('A-Za-z0-9', 8)}`,
    end: '(/|$)',
    folder: true,
    rules: anyKind,
  },
  // actool’s and ibtool’s helpers write these in the per-user temp folder, ignoring TMPDIR.
  {
    base: 'temp',
    path: `/actool-sprite-atlas-scratch-${uuid}`,
    end: '(/|$)',
    folder: true,
    rules: noLinks('DIRECTORY', 'REGULAR-FILE'),
  },
  { base: 'temp', path: `/${uuid}`, end: '$', folder: true, rules: noLinks('DIRECTORY') },
  {
    base: 'temp',
    path: `/${uuid}/assets\\.uicatalog`,
    end: '(-journal)?$',
    rules: noLinks('REGULAR-FILE'),
  },
  {
    base: 'temp',
    path: `/${uuid}/[^/]+\\.icon\\.xcassets`,
    end: '(/|$)',
    rules: noLinks('DIRECTORY', 'REGULAR-FILE'),
  },
  // ibtoold-<pid> names are guessable and stay behind, so links are refused.
  {
    base: 'temp',
    path: '/ibtoold-[0-9]+',
    end: `(/IB(/${uuid}\\.(HostToRemote|RemoteToHost))?)?$`,
    folder: true,
    rules: (pattern, _base, pipeMode) =>
      pipeMode === undefined ? [] : ownPipes(pattern, pipeMode),
  },
  {
    base: 'temp',
    path: '/ibtoold-[0-9]+',
    end: '(/IB)?/?$',
    rules: (pattern) => [`(deny file-read-data (regex #"${pattern}"))`],
  },
  { base: 'temp', path: `/${uuid}\\.storyboard`, end: '$', rules: noLinks('REGULAR-FILE') },
  {
    base: 'temp',
    path: `/Untitled-${chars('A-Za-z0-9', 8)}\\.uicatalog`,
    end: '(-journal)?$',
    rules: noLinks('REGULAR-FILE'),
  },
  {
    base: 'temp',
    path: `/(${uuid}/)?\\.?[^/]+_${uuid}-[0-9]+-${chars('0-9A-F', 16)}\\.png`,
    end: `(-${chars('A-Za-z0-9', 6)})?$`,
    rules: noLinks('REGULAR-FILE'),
  },
  // xcodebuild writes its result bundle here, ignoring TMPDIR.
  {
    base: 'temp',
    path: `/${resultBundle}`,
    end: '(/|$)',
    folder: true,
    rules: noLinks('DIRECTORY', 'REGULAR-FILE'),
  },
  // Xcode’s package resolution writes <package>.dia here whatever its cache options say. Plain files only, so no link
  // can send the user’s own builds elsewhere.
  {
    base: 'manifests',
    path: '/[^/]+\\.dia',
    end: '$',
    rules: (pattern, base) => [
      `(allow ${ownTemp} (require-all (regex #"${pattern}") (vnode-type REGULAR-FILE)))`,
      `(deny file-link (regex #"${base}/"))`,
    ],
  },
  // Xcode’s package resolution compiles Package.swift with this Clang module cache, ignoring CLANG_MODULE_CACHE_PATH.
  {
    base: 'modules',
    path: '',
    end: '(/|$)',
    rules: (pattern, base) => [
      `(allow ${ownTemp} (require-all (regex #"${pattern}") (require-any (vnode-type DIRECTORY) (vnode-type REGULAR-FILE))))`,
      `(deny file-link (regex #"${base}/"))`,
    ],
  },
]

// SwiftPM locks a package folder with a file named after its path, with / as _, in the per-user temp folder.
const packageLock = (name: string) => `/${name}_[^/]+\\.lock`

function packageLockRules(base: string, own: readonly string[]): string[] {
  return [
    ...own.flatMap((dir) =>
      /["\n\r]/.test(dir)
        ? []
        : [
            `(allow ${ownTemp} (require-all (regex #"${base}${packageLock(escapeRegex(dir.replaceAll('/', '_')))}$") (vnode-type REGULAR-FILE)))`,
          ],
    ),
    `(deny file-link (regex #"${base}${packageLock('_[^/]*')}$"))`,
  ]
}

const tempNames = new RegExp(
  `^(${places.flatMap((place) => (place.folder === true ? [place.path.slice(1)] : [])).join('|')})$`,
  'i',
)

const anyUserFolder = (kind: 'T' | 'C') => `/(?:private/)?var/folders/[^/\\s]+/[^/\\s]+/${kind}`

const anyBase: Record<Base, string> = {
  saves: `(?:${anyUserFolder('T')}/TemporaryItems|/\\.TemporaryItems/folders\\.[0-9]+/TemporaryItems)`,
  temp: anyUserFolder('T'),
  manifests: '/org\\.swift\\.swiftpm/manifests/ManifestLoading',
  modules: `${anyUserFolder('C')}/clang/ModuleCache`,
}

const anyPlace = new RegExp(
  [
    ...places.map((place) => `${anyBase[place.base]}${place.path}`),
    // Not packageLock: its two adjacent open runs take quadratic time on a long output line.
    `${anyBase.temp}/_[^/]*\\.lock`,
  ].join('|'),
  'i',
)

export function namesXcodePlace(line: string): boolean {
  return anyPlace.test(line)
}

export function xcodeRules(
  folders: XcodeFolders,
  own: readonly string[],
  pipeMode: number | undefined,
): string[] {
  const at: Record<Base, readonly string[]> = {
    saves: folders.saves,
    temp: folders.userTemp === undefined ? [] : [folders.userTemp],
    manifests: folders.manifestLogs === undefined ? [] : [folders.manifestLogs],
    modules: folders.moduleCache === undefined ? [] : [folders.moduleCache],
  }
  return (['saves', 'temp', 'manifests', 'modules'] as const).flatMap((kind) =>
    at[kind].flatMap((dir) => {
      const base = `^${escapeRegex(dir)}`
      return [
        ...places.flatMap((place) =>
          place.base === kind
            ? place.rules(`${base}${place.path}${place.end}`, base, pipeMode)
            : [],
        ),
        ...(kind === 'temp' ? packageLockRules(base, own) : []),
      ]
    }),
  )
}

export async function xcodeFolders(search: XcodeSearch): Promise<XcodeFolders> {
  const { tedHome, perUserTemp } = search
  const found: XcodeFolders = { saves: [], unlisted: [] }
  if (perUserTemp !== undefined) {
    const saves = path.join(perUserTemp, 'TemporaryItems')
    if (!inside(saves, tedHome) && !inside(tedHome, saves)) found.saves.push(saves)
    for (const dir of search.own) {
      const volume = await (search.volumeSaves ?? volumeSaveFolder)(dir, perUserTemp)
      if (
        volume === undefined ||
        found.saves.includes(volume) ||
        [tedHome, ...search.externalStorage].some((root) => overlaps(root, volume))
      )
        continue
      found.saves.push(volume)
      found.unlisted.push(volume)
    }
    const [first = ''] = path.relative(perUserTemp, tedHome).split(path.sep)
    if (!inside(tedHome, perUserTemp) && !tempNames.test(first)) found.userTemp = perUserTemp
  }
  const apart = (dir: string) => !inside(tedHome, dir) && !inside(dir, tedHome)
  const logs = await manifestLogFolder(search.env)
  if (logs !== undefined && apart(logs)) found.manifestLogs = logs
  const modules = await moduleCacheFolder(await search.userCache())
  if (modules !== undefined && apart(modules)) found.moduleCache = modules
  return found
}

// Foundation saves a file on a volume other than the per-user temp folder's through that volume's own
// .TemporaryItems/folders.<uid>/TemporaryItems, so Xcode's saves into a cache on another drive land there.
async function volumeSaveFolder(dir: string, userTemp: string): Promise<string | undefined> {
  try {
    const device = (await stat(dir)).dev
    if ((await stat(userTemp)).dev === device) return undefined
    let mount = dir
    for (let parent = path.dirname(mount); parent !== mount; parent = path.dirname(mount)) {
      if ((await stat(parent)).dev !== device) break
      mount = parent
    }
    const uid = process.getuid?.()
    if (uid === undefined) return undefined
    const top = await lstat(path.join(mount, '.TemporaryItems'))
    if (
      !top.isDirectory() ||
      top.isSymbolicLink() ||
      (top.uid !== uid && top.uid !== 0) ||
      ((top.mode & 0o022) !== 0 && (top.mode & 0o1000) === 0)
    )
      return undefined
    let current = path.join(mount, '.TemporaryItems')
    for (const part of [`folders.${uid}`, 'TemporaryItems']) {
      current = path.join(current, part)
      await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      const entry = await lstat(current)
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        entry.uid !== uid ||
        (entry.mode & 0o022) !== 0
      )
        return undefined
    }
    return /["\n\r]/.test(current) ? undefined : current
  } catch {
    return undefined
  }
}

async function manifestLogFolder(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const home = await real(env.HOME?.startsWith('/') ? env.HOME : homedir())
  const dir = path.join(
    home,
    'Library',
    'Caches',
    'org.swift.swiftpm',
    'manifests',
    'ManifestLoading',
  )
  const made = await mkdir(dir, { recursive: true }).then(
    () => true,
    () => false,
  )
  if (!made || /["\n\r]/.test(dir)) return undefined
  const found = await realpath(dir).catch(() => undefined)
  return found === dir ? dir : undefined
}

async function moduleCacheFolder(userCache: string | undefined): Promise<string | undefined> {
  if (userCache === undefined) return undefined
  const dir = path.join(userCache, 'clang', 'ModuleCache')
  const made = await mkdir(dir, { recursive: true }).then(
    () => true,
    () => false,
  )
  if (!made) return undefined
  const found = await realpath(dir).catch(() => undefined)
  return found === dir ? dir : undefined
}
