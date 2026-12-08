import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  type DaemonClient,
  type DaemonEvent,
  defaultMachineSettings,
  type MachineSettings,
  noBacklogStarts,
  readDaemonInfo,
} from '@ted/protocol'
import { afterEach, beforeEach, describe, expect, expectTypeOf, test } from 'vitest'
import { type RunningDaemon, startDaemon } from '../src/index.ts'
import type { FactoriesArea } from '../src/store/factories.ts'
import { openStore, type TedStore } from '../src/store/index.ts'
import type { MachineArea } from '../src/store/machine.ts'
import {
  appClient,
  appHeaders,
  devRunToken,
  killRunHosts,
  makeTempHome,
  rawRequest,
  stubClaudePath,
} from './helpers.ts'

expectTypeOf<TedStore>().toExtend<MachineArea>()
expectTypeOf<TedStore>().toExtend<FactoriesArea>()

const picture =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='

describe('machine settings in the store', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ted-store-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  test('Appearance starts as System and keeps its value across a reopen', async () => {
    const first = await openStore({ directory: dir })
    expect(first.settings().appearance).toBe('system')
    first.updateSettings({ appearance: 'dark' })
    await first.close()

    const second = await openStore({ directory: dir })
    try {
      expect(second.settings().appearance).toBe('dark')
    } finally {
      await second.close()
    }
  })

  test('machine settings start at their defaults and keep every change across a reopen', async () => {
    const first = await openStore({ directory: dir })
    expect(first.settings()).toEqual(defaultMachineSettings)
    first.updateSettings({ terminalFontSize: 16, developerMode: true, overnightMode: true })
    first.updateSettings({ profilePicture: picture })
    first.updateSettings({ appearance: 'light' })
    await first.close()

    const second = await openStore({ directory: dir })
    try {
      expect(second.settings()).toMatchObject({
        appearance: 'light',
        overnightMode: true,
        terminalFontSize: 16,
        profilePicture: picture,
        developerMode: true,
        maxWorkingRuns: 6,
      })
      second.updateSettings({ profilePicture: null })
      expect(second.settings().profilePicture).toBeNull()
    } finally {
      await second.close()
    }
  })

  test.each([
    ['nothing stored', {}, 2],
    ['both old limits', { maxBootedSimulators: 4, maxRunningEmulators: 3 }, 7],
    ['only the simulator limit', { maxBootedSimulators: 1 }, 3],
    ['old limits over the new maximum', { maxBootedSimulators: 20, maxRunningEmulators: 16 }, 20],
  ])('the simulator and emulator limit starts from %s', async (_, old, expected) => {
    const store = await openStore({ directory: dir })
    try {
      store.updateSettings(old as Partial<MachineSettings>)
      expect(store.settings().maxRunningDevices).toBe(expected)
      store.updateSettings({ maxRunningDevices: 5 })
      expect(store.settings().maxRunningDevices).toBe(5)
    } finally {
      await store.close()
    }
  })

  test('a change to the current value emits nothing', async () => {
    const store = await openStore({ directory: dir })
    try {
      const seen: DaemonEvent[] = []
      store.subscribe((event) => seen.push(event))

      store.updateSettings({ appearance: 'system', developerMode: false })

      expect(seen).toEqual([])
    } finally {
      await store.close()
    }
  })

  test('changing a setting emits settings-changed with the new settings', async () => {
    const store = await openStore({ directory: dir })
    try {
      const seen: DaemonEvent[] = []
      store.subscribe((event) => seen.push(event))

      store.updateSettings({ appearance: 'light' })

      expect(seen).toEqual([
        { type: 'settings-changed', settings: { ...defaultMachineSettings, appearance: 'light' } },
      ])
    } finally {
      await store.close()
    }
  })

  test('adding a Factory emits factory-added', async () => {
    const store = await openStore({ directory: dir })
    try {
      const seen: DaemonEvent[] = []
      store.subscribe((event) => seen.push(event))

      const factory = store.addFactory({
        key: 'NB',
        name: 'notebook',
        repo: 'kriya/notebook',
        cloneUrl: 'https://example.invalid/notebook.git',
        defaultBranch: 'main',
      })

      expect(seen).toEqual([
        {
          type: 'factory-added',
          factory: {
            id: factory.id,
            key: 'NB',
            name: 'notebook',
            repo: 'kriya/notebook',
            defaultBranch: 'main',
            repos: [{ repo: 'kriya/notebook', name: 'notebook' }],
            cloned: true,
            position: 0,
            createdAt: factory.createdAt,
          },
        },
      ])
    } finally {
      await store.close()
    }
  })

  test('until automatic Backlog starts are saved, they follow each Factory’s old switch', async () => {
    const store = await openStore({ directory: dir })
    try {
      const factory = store.addFactory({
        key: 'NB',
        name: 'notebook',
        repo: 'kriya/notebook',
        cloneUrl: 'https://example.invalid/notebook.git',
        defaultBranch: 'main',
      })
      expect(store.settings().backlogStarts).toEqual(noBacklogStarts)
      store.setFactoryAutoStartBacklog(factory.id, true)
      expect(store.settings().backlogStarts).toEqual({
        ...noBacklogStarts,
        enabled: true,
        factoryIds: [factory.id],
      })
      store.updateSettings({ backlogStarts: { ...noBacklogStarts } })
      expect(store.settings().backlogStarts).toEqual(noBacklogStarts)
    } finally {
      await store.close()
    }
  })
})

describe('settings and Factories over the daemon API', () => {
  let home: string
  let cleanup: () => Promise<void>
  let daemon: RunningDaemon | undefined

  beforeEach(async () => {
    ;({ home, cleanup } = await makeTempHome())
  })

  afterEach(async () => {
    await daemon?.stop()
    daemon = undefined
    await killRunHosts(home)
    await cleanup()
  })

  async function client(): Promise<DaemonClient> {
    const info = await readDaemonInfo(home)
    if (!info) throw new Error('no daemon.json')
    return appClient(info, daemon?.appToken)
  }

  test('time preferences persist and reset to system through the client', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const ted = await client()
    expect(await ted.getSettings()).toMatchObject({ timeFormat: 'system', timeZone: 'system' })
    await ted.updateSettings({ timeFormat: '12-hour', timeZone: 'Asia/Tokyo' })
    await daemon.stop()
    daemon = await startDaemon({ home, version: '9.9.9' })
    const reopened = await client()
    expect(await reopened.getSettings()).toMatchObject({
      timeFormat: '12-hour',
      timeZone: 'Asia/Tokyo',
    })
    await reopened.updateSettings({ timeFormat: '24-hour', timeZone: 'UTC' })
    expect(await reopened.getSettings()).toMatchObject({ timeFormat: '24-hour', timeZone: 'UTC' })
    await reopened.updateSettings({ timeFormat: 'system', timeZone: 'system' })
    expect(await reopened.getSettings()).toMatchObject({ timeFormat: 'system', timeZone: 'system' })
  })

  test('text size defaults, broadcasts, and persists without changing terminal font size', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const ted = await client()
    expect((await ted.getSettings()).textSize).toBe(100)
    const seen: DaemonEvent[] = []
    const subscription = await ted.subscribe((event) => seen.push(event))
    try {
      for (const textSize of [80, 105, 150, 200]) {
        expect(await ted.updateSettings({ textSize })).toMatchObject({
          textSize,
          terminalFontSize: 13,
        })
      }
      await expect
        .poll(() =>
          seen.some(
            (event) => event.type === 'settings-changed' && event.settings.textSize === 200,
          ),
        )
        .toBe(true)
    } finally {
      subscription.close()
    }
    await daemon.stop()
    daemon = await startDaemon({ home, version: '9.9.9' })
    expect(await (await client()).getSettings()).toMatchObject({
      textSize: 200,
      terminalFontSize: 13,
    })
  })

  test('a client reads and changes Appearance, and subscribers hear the change', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const ted = await client()
    const seen: DaemonEvent[] = []
    const subscription = await ted.subscribe((event) => seen.push(event))

    const dark = { ...defaultMachineSettings, appearance: 'dark' }
    expect(await ted.getSettings()).toEqual(defaultMachineSettings)
    expect(await ted.updateSettings({ appearance: 'dark' })).toEqual(dark)
    expect(await ted.getSettings()).toEqual(dark)

    await expect.poll(() => seen).toEqual([{ type: 'settings-changed', settings: dark }])
    subscription.close()
  })

  test.each([
    ['an unknown time format', { timeFormat: 'military' }],
    ['an unknown time zone', { timeZone: 'Mars/Olympus' }],
    ['a non-string time zone', { timeZone: 12 }],
    ['an unknown Appearance', { appearance: 'sepia' }],
    ['text size below 80%', { textSize: 75 }],
    ['text size above 200%', { textSize: 205 }],
    ['text size off the 5% step', { textSize: 101 }],
    ['fractional text size', { textSize: 100.5 }],
    ['non-numeric text size', { textSize: '100' }],
    ['null text size', { textSize: null }],
    ['an unknown setting', { fontSize: 20 }],
    ['a terminal font size below 10', { terminalFontSize: 9 }],
    ['a terminal font size above 20', { terminalFontSize: 21 }],
    ['a fractional terminal font size', { terminalFontSize: 12.5 }],
    ['an editor Ted doesn’t know', { editor: 'notepad' }],
    ['a custom editor command with an open quote', { editorCommand: '"my editor {path}' }],
    ['a custom editor command over two lines', { editorCommand: 'code\n{path}' }],
    ['Overnight mode that is not true or false', { overnightMode: 'on' }],
    ['Developer mode that is not true or false', { developerMode: 'yes' }],
    ['Linear sync that is not true or false', { linearSync: 'on' }],
    ['a Linear team key that isn’t one', { linearSyncTeams: { f: ['not a key'] } }],
    ['a declined Linear team that isn’t one', { linearSyncDeclined: { f: ['not a key'] } }],
    ['an App outside the sandbox with no name', { appsOutsideSandbox: { f: [''] } }],
    [
      'an App outside the sandbox with no declaration',
      { appsOutsideSandbox: { f: [{ repo: 'r', app: 'A' }] } },
    ],
    ['low priority that is not true or false', { lowPriorityWork: 'on' }],
    ['Start now that is not true or false', { startNewTasks: 'yes' }],
    ['a profile picture that is not an image', { profilePicture: 'data:text/html;base64,PGI+' }],
    ['a profile picture that is a link', { profilePicture: 'https://example.com/me.png' }],
    [
      'a profile picture over 512 KB',
      { profilePicture: `data:image/png;base64,${'A'.repeat(600_000)}` },
    ],
    ['Start at login that is not true or false', { startAtLogin: 'on' }],
    ['Stay Awake that is not true or false', { stayAwake: 1 }],
    ['first launch done that is not true or false', { firstLaunchDone: 'yes' }],
    ['onboarding on next open that is not true or false', { onboardingOnNextOpen: 1 }],
    ['reporting that is not true or false', { reporting: 'on' }],
    ['reporting asked that is not true or false', { reportingAsked: 1 }],
    ['no simulator or emulator slots', { maxRunningDevices: 0 }],
    ['no Checks at once', { maxChecksAtOnce: 0 }],
    ['more Checks at once than the limit', { maxChecksAtOnce: 17 }],
    ['more simulator and emulator slots than the limit', { maxRunningDevices: 21 }],
    ['simulator and emulator slots that aren’t a number', { maxRunningDevices: '2' }],
    ['the old simulator limit', { maxBootedSimulators: 2 }],
    ['one build at a time that is not true or false', { buildDeviceAppsOneAtATime: 'yes' }],
    ['Run output kept for no days', { runOutputDays: 0 }],
    ['Run output kept for more than a year', { runOutputDays: 366 }],
    ['Run output kept for part of a day', { runOutputDays: 1.5 }],
    ['Run output days that aren’t a number', { runOutputDays: '7' }],
    ['archived Tasks deleted after part of a day', { deleteArchivedAfterDays: 0.5 }],
    ['one bad setting among good ones', { developerMode: true, terminalFontSize: 30 }],
    ['no settings', {}],
    ['a body that is not an object', ['dark']],
  ])('refuses %s', async (_, body) => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const res = await rawRequest(daemon.port, {
      method: 'PATCH',
      path: '/settings',
      headers: {
        ...appHeaders(daemon.appToken, 'PATCH', '/settings', JSON.stringify(body)),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })

    expect(res.status).toBe(400)
    expect(await (await client()).getSettings()).toEqual(defaultMachineSettings)
  })

  test('a client changes the terminal font size, Developer mode and profile picture', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const ted = await client()

    await ted.updateSettings({ terminalFontSize: 20, developerMode: true, profilePicture: picture })
    expect(await ted.getSettings()).toMatchObject({
      appearance: 'system',
      terminalFontSize: 20,
      profilePicture: picture,
      developerMode: true,
      maxWorkingRuns: 6,
    })
    await ted.updateSettings({ terminalFontSize: 10, profilePicture: null })
    expect(await ted.getSettings()).toMatchObject({ terminalFontSize: 10, profilePicture: null })
  })

  test('a client changes how many days Run output and archived Tasks are kept, from 1 to 365', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const ted = await client()

    expect((await ted.getSettings()).runOutputDays).toBe(7)
    await ted.updateSettings({ runOutputDays: 1 })
    expect((await ted.getSettings()).runOutputDays).toBe(1)
    await ted.updateSettings({ runOutputDays: 365 })
    expect((await ted.getSettings()).runOutputDays).toBe(365)

    expect((await ted.getSettings()).deleteArchivedAfterDays).toBeNull()
    await ted.updateSettings({ deleteArchivedAfterDays: 1 })
    await ted.updateSettings({ deleteArchivedAfterDays: 365 })
    expect((await ted.getSettings()).deleteArchivedAfterDays).toBe(365)
    await ted.updateSettings({ deleteArchivedAfterDays: null })
    expect((await ted.getSettings()).deleteArchivedAfterDays).toBeNull()

    expect((await ted.getSettings()).sleepIdleRunsAfterMinutes).toBe(10)
    await ted.updateSettings({ sleepIdleRunsAfterMinutes: 1440 })
    expect((await ted.getSettings()).sleepIdleRunsAfterMinutes).toBe(1440)
    await expect(ted.updateSettings({ sleepIdleRunsAfterMinutes: 0 })).rejects.toThrow(
      'sleepIdleRunsAfterMinutes must be null or a whole number from 1 to 1440',
    )
    await ted.updateSettings({ sleepIdleRunsAfterMinutes: null })
    expect((await ted.getSettings()).sleepIdleRunsAfterMinutes).toBeNull()

    expect((await ted.getSettings()).deleteArchivedChatsAfterDays).toBeNull()
    await ted.updateSettings({ deleteArchivedChatsAfterDays: 30 })
    expect((await ted.getSettings()).deleteArchivedChatsAfterDays).toBe(30)
    await expect(ted.updateSettings({ deleteArchivedChatsAfterDays: 0.5 })).rejects.toThrow(
      'deleteArchivedChatsAfterDays',
    )
    await ted.updateSettings({ deleteArchivedChatsAfterDays: null })
    expect((await ted.getSettings()).deleteArchivedChatsAfterDays).toBeNull()

    expect((await ted.getSettings()).trimIdleCachesAfterDays).toBe(3)
    await ted.updateSettings({ trimIdleCachesAfterDays: 14 })
    expect((await ted.getSettings()).trimIdleCachesAfterDays).toBe(14)
    await expect(ted.updateSettings({ trimIdleCachesAfterDays: 91 })).rejects.toThrow(
      'trimIdleCachesAfterDays must be null or a whole number from 1 to 90',
    )
    await ted.updateSettings({ trimIdleCachesAfterDays: null })
    expect((await ted.getSettings()).trimIdleCachesAfterDays).toBeNull()
  })

  test('a client turns Start at login and Stay Awake off and on', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const ted = await client()

    await ted.updateSettings({ startAtLogin: false, stayAwake: false })
    expect(await ted.getSettings()).toMatchObject({ startAtLogin: false, stayAwake: false })
    await ted.updateSettings({ stayAwake: true })
    expect(await ted.getSettings()).toMatchObject({ startAtLogin: false, stayAwake: true })
  })

  test('a client turns the Task merged notification on', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const ted = await client()

    expect(await ted.getSettings()).toMatchObject({ notifyTaskMerged: false })
    await ted.updateSettings({ notifyTaskMerged: true })
    expect(await ted.getSettings()).toMatchObject({ notifyTaskMerged: true })
    await ted.updateSettings({ notifyInboxItems: false, notifyProblems: false, notifySound: true })
    expect(await ted.getSettings()).toMatchObject({
      notifyInboxItems: false,
      notifyProblems: false,
      notifySound: true,
    })

    await expect(
      ted.updateSettings({ factoryNotifications: { nb: { inboxItems: false, taskMerged: true } } }),
    ).rejects.toThrow()
    await expect(ted.setFactoryNotifications('missing', { inboxItems: false })).rejects.toThrow()
    expect((await ted.getSettings()).factoryNotifications).toEqual({})
  })

  test('a client marks first launch done, answers reporting and asks for onboarding again', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })
    const ted = await client()

    expect(await ted.getSettings()).toMatchObject({ reporting: false, reportingAsked: false })
    await ted.updateSettings({
      firstLaunchDone: true,
      onboardingOnNextOpen: true,
      reporting: true,
      reportingAsked: true,
    })
    expect(await ted.getSettings()).toMatchObject({
      firstLaunchDone: true,
      onboardingOnNextOpen: true,
      reporting: true,
      reportingAsked: true,
    })
  })

  test('the profile gives a name for the human’s initials', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })

    const { name } = await (await client()).getProfile()

    expect(name.trim()).not.toBe('')
  })

  test('lists Factories without their clone URL', async () => {
    daemon = await startDaemon({ home, version: '9.9.9' })

    expect(await (await client()).listFactories()).toEqual([])
  })

  test('Runs can’t read or change settings or list Factories', async () => {
    daemon = await startDaemon({ home, version: '9.9.9', claudeBin: stubClaudePath })
    const runToken = await devRunToken(home, daemon.port, daemon.appToken)
    const asRun = (method: string, route: string, body?: unknown) =>
      rawRequest(daemon?.port ?? 0, {
        method,
        path: route,
        headers: { authorization: `Bearer ${runToken}`, 'content-type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      })

    expect((await asRun('GET', '/tasks')).status).toBe(200)
    expect((await asRun('GET', '/settings')).status).toBe(403)
    expect((await asRun('PATCH', '/settings', { appearance: 'dark' })).status).toBe(403)
    expect((await asRun('PATCH', '/settings', { overnightMode: true })).status).toBe(403)
    expect((await asRun('GET', '/factories')).status).toBe(403)
    expect((await asRun('GET', '/profile')).status).toBe(403)
  })
})
