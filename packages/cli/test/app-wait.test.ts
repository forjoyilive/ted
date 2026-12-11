import { expect, test } from 'vitest'
import {
  appWait,
  appWaitLine,
  lastLogLine,
  stillLine,
  waitReporter,
  whilePending,
} from '../src/app-wait.ts'

const slotTaken =
  'Every simulator and emulator slot is taken, so Ted asked the human which one to shut down. Waiting for an answer…'

test('ted run-app says the human was asked only while Ted is still asking', () => {
  const iPhone = { name: 'iPhone', state: 'waiting', kind: 'ios-simulator' } as const
  expect(appWaitLine({ ...iPhone, asking: true }, false)).toBe(slotTaken)
  expect(appWaitLine({ ...iPhone, waitingOn: { displayId: 'NB-2', app: 'Watch' } }, false)).toBe(
    'Waiting for NB-2’s Watch to finish building…',
  )
  expect(appWaitLine(iPhone, false)).toBeUndefined()
})

test('ted run-app names every slot wait the daemon reports', () => {
  const iPhone = { name: 'iPhone', state: 'waiting', kind: 'ios-simulator' } as const
  expect(appWaitLine({ ...iPhone, deviceWait: { kind: 'device' } }, false)).toBe(
    'Waiting for a free simulator slot for iPhone…',
  )
  expect(
    appWaitLine({ ...iPhone, kind: 'android-emulator', deviceWait: { kind: 'device' } }, false),
  ).toBe('Waiting for a free emulator slot for iPhone…')
  expect(appWaitLine({ ...iPhone, deviceWait: { kind: 'busy' } }, false)).toBe(
    'Waiting to start iPhone until this computer is less busy…',
  )
  expect(appWaitLine({ ...iPhone, deviceWait: { kind: 'line' } }, false)).toBe(
    'Waiting for the Apps ahead of iPhone in line…',
  )
})

test('ted run-app says when any App is starting', () => {
  expect(appWait({ name: 'Site', repo: 'web', state: 'starting', kind: 'web' }, false)).toEqual({
    line: 'Starting Site…',
    still: 'Still starting Site',
    log: { repo: 'web', name: 'Site' },
  })
})

test('ted run-app says an App is starting while Ted prepares its device, before the App lists as started', () => {
  const iPhone = { name: 'iPhone', repo: 'mobile', kind: 'ios-simulator' } as const
  for (const state of ['stopped', 'exited', 'failed'] as const) {
    expect(appWait({ ...iPhone, state }, false, true)).toEqual({
      line: 'Starting iPhone…',
      still: 'Still starting iPhone',
    })
    expect(appWait({ ...iPhone, state }, false)).toBeUndefined()
  }
  expect(appWait({ ...iPhone, state: 'running' }, false, true)).toBeUndefined()
  expect(
    appWaitLine({ ...iPhone, state: 'stopped', previewStep: { step: 'relay', since: '' } }, false),
  ).toBe('Starting the local relay for iPhone…')
})

test('ted run-app names each step of a paired preview before the phone App starts', () => {
  const phone = { name: 'Ted Dev iPhone', state: 'stopped', kind: 'ios-simulator' } as const
  const since = '2026-12-11T10:00:00.000Z'
  expect(appWait({ ...phone, previewStep: { step: 'setup', since } }, false)).toEqual({
    line: 'Preparing the desktop preview for Ted Dev iPhone…',
    still: 'Still preparing the desktop preview for Ted Dev iPhone',
  })
  const relay = { repo: 'ted-mobile', name: 'Relay' }
  expect(appWait({ ...phone, previewStep: { step: 'relay', since, app: relay } }, false)).toEqual({
    line: 'Starting the local relay for Ted Dev iPhone…',
    still: 'Still starting the local relay for Ted Dev iPhone',
    log: relay,
  })
  expect(
    appWaitLine(
      { ...phone, previewStep: { step: 'desktop', since, app: { repo: 'ted', name: 'Preview' } } },
      false,
    ),
  ).toBe('Starting the desktop preview for Ted Dev iPhone…')
})

test('an Automation Run waits for a slot without asking', () => {
  expect(appWaitLine({ name: 'Pixel', state: 'waiting', kind: 'android-emulator' }, true)).toBe(
    'Waiting for an emulator slot to free up…',
  )
})

test('ted run-app waits for a phone App to finish building and launch', () => {
  const iPhone = {
    name: 'iPhone',
    state: 'running',
    kind: 'ios-simulator',
    simulator: { device: 'iPhone 17', booted: true },
  } as const
  expect(appWaitLine({ ...iPhone, building: true }, false)).toBe(
    'Waiting for iPhone to finish building and launch on iPhone 17…',
  )
  expect(appWaitLine(iPhone, false)).toBeUndefined()
  expect(appWaitLine({ name: 'Site', state: 'running', kind: 'web' }, false)).toBeUndefined()
})

test('a wait prints once, then a reminder each minute it lasts, and again when it changes', () => {
  let now = 0
  const report = waitReporter(() => now)
  const building = { line: 'Waiting for iPhone to build…', still: 'Still building iPhone' }
  expect(report(building)).toEqual({ line: building.line })
  now = 30_000
  expect(report(building)).toBeUndefined()
  now = 60_000
  expect(report(building)).toEqual({ minutes: 1 })
  now = 90_000
  expect(report(building)).toBeUndefined()
  now = 185_000
  expect(report(building)).toEqual({ minutes: 3 })
  const asking = { line: 'Waiting for an answer…', still: 'Still waiting' }
  expect(report(asking)).toEqual({ line: asking.line })
  now = 200_000
  expect(report(asking)).toBeUndefined()
  expect(report(undefined)).toBeUndefined()
  expect(report(asking)).toEqual({ line: asking.line })
})

test('a reminder shows the elapsed minutes and the last line of the log, shortened to one line', () => {
  const wait = { line: 'Waiting…', still: 'Still building iPhone' }
  expect(stillLine(wait, 4)).toBe('Still building iPhone (4 min)')
  expect(stillLine(wait, 4, '› Compiling\n\u001b[32m› Linking Ted\u001b[0m\n\n')).toBe(
    'Still building iPhone (4 min): › Linking Ted',
  )
  expect(stillLine(wait, 2, '  \n')).toBe('Still building iPhone (2 min)')
  expect(lastLogLine('Downloading 10%\rDownloading 55%')).toBe('Downloading 55%')
  expect(lastLogLine(`${'a'.repeat(130)}\n`)).toBe(`${'a'.repeat(119)}…`)
})

test('ted run-app keeps checking the App while the start request is still running', async () => {
  let ticks = 0
  let finish: (value: string) => void = () => {}
  const start = new Promise<string>((resolve) => {
    finish = resolve
  })
  const waited = whilePending(start, 5, async () => {
    ticks += 1
    if (ticks === 3) finish('started')
  })
  expect(await waited).toBe('started')
  expect(ticks).toBeGreaterThanOrEqual(3)
  await expect(
    whilePending(Promise.reject(new Error('refused')), 5, async () => {}),
  ).rejects.toThrow('refused')
})
