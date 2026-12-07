export const sandboxGroupNames = [
  'ios-xcode',
  'ios-simulator',
  'android-emulator',
  'shared-tmp',
  'factory-cache',
  'electron',
  'network',
] as const

export type SandboxGroup = (typeof sandboxGroupNames)[number]

export interface SandboxGroupInfo {
  name: SandboxGroup
  label: string
  summary: string
  opens: readonly string[]
}

export const sandboxGroups: readonly SandboxGroupInfo[] = [
  {
    name: 'ios-xcode',
    label: 'Xcode and SwiftPM builds',
    summary:
      'What Xcode, SwiftPM, actool and ibtool write outside TMPDIR, and the iOS Simulator runtimes Xcode reads. This is shared access on the user’s Mac: every process of the user uses these folders.',
    opens: [
      'Per-user temp folder: TemporaryItems/NSIRD_(xcodebuild|SWBBuildService|XCBBuildService|actool|ibtool|ibtoold|swift-build|swift-run|swift-test)_*',
      'Per-user temp folder: SwiftPM’s TemporaryDirectory.XXXXXX and Swift Build’s swbuild.tmp.XXXXXXXX',
      'Per-user temp folder: actool’s and ibtoold’s temp items, and ibtoold-<pid> pipes',
      'Per-user temp folder: xcodebuild’s ResultBundle_<date>_<time>.xcresult',
      'Per-user temp folder: SwiftPM’s lock files for the command’s own folders, named after the folder’s path with / as _',
      'Per-user cache folder: clang/ModuleCache, the Clang module cache Xcode’s package resolution uses: read and write',
      '~/Library/Caches/org.swift.swiftpm/manifests/ManifestLoading: plain .dia files',
      'Runs with others-execute added to the umask, so its ibtoold pipes stay apart from the user’s own',
      'Reads iOS Simulator runtimes mounted at /private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-*',
    ],
  },
  {
    name: 'ios-simulator',
    label: 'iOS Simulator',
    summary:
      'The CoreSimulator services and device folders that simctl and xcodebuild use to reach a simulator. An ios-simulator App gets this group.',
    opens: [
      'macOS: services whose names start with com.apple.CoreSimulator.',
      '~/Library/Developer/CoreSimulator: read',
      'Reads iOS Simulator runtimes mounted at /private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-*',
    ],
  },
  {
    name: 'android-emulator',
    label: 'Android emulator and adb',
    summary:
      'The adb server and emulator ports on this machine, and the Android SDK folders. An android-emulator App gets this group.',
    opens: [
      'localhost TCP 5037 (the adb server) and 5554–5585 (emulator console and adb ports)',
      '~/Library/Android/sdk, $ANDROID_HOME and $ANDROID_SDK_ROOT: read',
      'Linux: the same ports, forwarded into the command’s own network by pasta (needs the passt package)',
    ],
  },
  {
    name: 'shared-tmp',
    label: 'Shared /tmp folder',
    summary:
      'Reading and writing /private/tmp (/tmp) on macOS, for tools that ignore TMPDIR. This is shared access on the user’s Mac: every process of the user uses this folder.',
    opens: ['/private/tmp: read and write'],
  },
  {
    name: 'factory-cache',
    label: 'Shared Factory cache',
    summary:
      'A folder every Task in this Factory shares, for build output worth keeping between Tasks. Ted sets TED_FACTORY_CACHE to it. Any Task’s command with this group can change what the others read, so give it only to the App, Check or setup that saves builds there.',
    opens: [
      'TED_HOME/factory-cache/<factory-id>: read and write, for commands of a Task in that Factory',
      'Sets TED_FACTORY_CACHE to that folder',
    ],
  },
  {
    name: 'electron',
    label: 'Electron and its windows',
    summary:
      'The macOS services an Electron app needs to start and open a window. electron: true on an App gives it this group.',
    opens: [
      'macOS: com.apple.coreservices.launchservicesd, which Electron checks in with at launch',
      'macOS: com.apple.windowserver.active, without which no window opens',
      'Sets TED_SANDBOX_ELECTRON=1, so tools know Electron can start in this sandbox',
    ],
  },
  {
    name: 'network',
    label: 'Network access',
    summary:
      'Connections to any host, for package installs and Apps that call outside services. Without it a command reaches only loopback, or nothing when the Factory sets sandbox_network: none.',
    opens: [
      'Outbound connections to any IP address',
      'DNS lookups through mDNSResponder (macOS)',
      'Host networking (Linux)',
    ],
  },
]

export function isSandboxGroup(name: string): name is SandboxGroup {
  return sandboxGroupNames.some((n) => n === name)
}

export type SocketAccess = `socket:${string}`

export type SandboxAccess = SandboxGroup | SocketAccess

export interface NamedSocket {
  name: string
  path: string
}

const socketPrefix = 'socket:'

export function isSocketName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(name)
}

export function socketAccess(name: string): SocketAccess {
  return `${socketPrefix}${name}`
}

export function isSandboxAccess(entry: string): entry is SandboxAccess {
  return isSandboxGroup(entry) || socketOf(entry) !== undefined
}

export function socketOf(entry: string): string | undefined {
  if (!entry.startsWith(socketPrefix)) return undefined
  const name = entry.slice(socketPrefix.length)
  return isSocketName(name) ? name : undefined
}

export function accessGroups(access: readonly SandboxAccess[] | undefined): SandboxGroup[] {
  return (access ?? []).filter(isSandboxGroup)
}

export function accessSockets(access: readonly SandboxAccess[] | undefined): string[] {
  return (access ?? []).flatMap((entry) => socketOf(entry) ?? [])
}
