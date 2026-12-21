import type { SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { type DemoManifest, demoEnvironment, demoHome } from '@ted/daemon/demo'
import { expect, test } from 'vitest'
import {
  openSampleData,
  type SampleDataLauncher,
  sampleAppArgs,
  sampleLaunchHome,
} from '../src/sample-data.ts'

interface Started {
  command: string
  args: string[]
  options: SpawnOptions
  unref: boolean
}

function launcher(manifest: DemoManifest | undefined, seedExit = 0, launchError?: Error) {
  const started: Started[] = []
  const run = ((command: string, args: string[], options: SpawnOptions) => {
    const child = Object.assign(new EventEmitter(), {
      unref: () => {
        entry.unref = true
      },
    })
    const entry: Started = { command, args, options, unref: false }
    started.push(entry)
    if (args[0] === '/app/seed-sample.js')
      setImmediate(() => {
        child.emit('exit', seedExit)
      })
    else setImmediate(() => (launchError ? child.emit('error', launchError) : child.emit('spawn')))
    return child
  }) satisfies NonNullable<SampleDataLauncher['run']>
  const given: SampleDataLauncher = {
    home: '/home/me/.ted-sample',
    executable: '/Applications/Ted.app/Contents/MacOS/Ted',
    appArgs: [],
    seedScript: '/app/seed-sample.js',
    checkHome: async () => manifest,
    inheritedFdsEnv: () => ({}),
    environment: (home) => ({ TED_HOME: home, PATH: '/usr/bin' }),
    run,
  }
  return { given, started }
}

test('a ready sample opens straight away as a separate Ted on the sample home', async () => {
  const { given, started } = launcher({ version: 1, complete: true })
  await openSampleData(given)
  expect(started).toEqual([
    {
      command: '/Applications/Ted.app/Contents/MacOS/Ted',
      args: [],
      options: {
        env: { TED_HOME: '/home/me/.ted-sample', PATH: '/usr/bin' },
        detached: true,
        stdio: 'ignore',
      },
      unref: true,
    },
  ])
})

test('a missing sample is seeded first, and an incomplete one is reset, on Ted’s own runtime', async () => {
  for (const [manifest, args] of [
    [undefined, ['/app/seed-sample.js']],
    [{ version: 1, complete: false }, ['/app/seed-sample.js', '--reset']],
  ] as const) {
    const { given, started } = launcher(manifest)
    await openSampleData(given)
    expect(started.map((s) => s.args)).toEqual([args, []])
    expect(started[0]?.options.env).toMatchObject({
      TED_HOME: '/home/me/.ted-sample',
      ELECTRON_RUN_AS_NODE: '1',
    })
    expect(started[1]?.options.env?.ELECTRON_RUN_AS_NODE).toBeUndefined()
  }
})

test('sandboxed Ted Dev checks, seeds and opens a separate sample home inside the Task', async () => {
  const env = { HOME: '/home/me', TED_HOME: '/task/ted-home', TED_SANDBOX: '1' }
  const home = sampleLaunchHome(env, 'dev')
  expect(home).toBe('/task/ted-home/.ted-dev-demo')
  expect(sampleLaunchHome({ ...env, TED_SANDBOX: undefined }, 'dev')).toBe('/home/me/.ted-dev-demo')
  expect(sampleLaunchHome(env, 'release')).toBe('/home/me/.ted-sample')
  const { given, started } = launcher(undefined)
  await openSampleData({
    ...given,
    home,
    checkHome: async (folder) => {
      expect(folder).toBe(home)
      return undefined
    },
    environment: (folder) => demoEnvironment(folder, env),
  })
  expect(started.map(({ options }) => demoHome(options.env))).toEqual([home, home])
  for (const child of started) expect(child.options.env?.TED_DEMO).toBe('1')
})

test('each child gets a fresh descriptor list alongside the isolated sample home', async () => {
  const { given, started } = launcher(undefined)
  let fd = 3
  await openSampleData({ ...given, inheritedFdsEnv: () => ({ TED_INHERITED_FDS: `${fd++}:1:2` }) })
  expect(started.map(({ options }) => options.env?.TED_INHERITED_FDS)).toEqual(['3:1:2', '4:1:2'])
  for (const child of started) expect(child.options.env?.TED_HOME).toBe(given.home)
})

test('only a hidden preview inherits Electron launch switches and gets its own inspection port', () => {
  const switches = {
    hasSwitch: (name: string) => ['no-sandbox', 'remote-debugging-port'].includes(name),
    getSwitchValue: () => '',
  }
  const env = { TED_SANDBOX_ELECTRON: '1', TED_ELECTRON_HIDDEN: '1' }
  expect(sampleAppArgs('/app', switches, env)).toEqual([
    '/app',
    '--no-sandbox',
    '--remote-debugging-port=0',
  ])
  expect(sampleAppArgs('/app', switches, {})).toEqual(['/app'])
  expect(sampleAppArgs('/app', { ...switches, hasSwitch: () => false }, env)).toEqual(['/app'])
})

test('a hidden preview waits for the window and reports a crash before it loads', async () => {
  for (const outcome of ['ready', 'handoff', 'crash']) {
    const { given } = launcher({ version: 1, complete: true })
    const child = Object.assign(new EventEmitter(), { unref: () => {} })
    const opening = openSampleData({
      ...given,
      environment: (home) => ({ TED_HOME: home, TED_ELECTRON_HIDDEN: '1' }),
      run: (_command, _args, options) => {
        expect(options.stdio).toContain('ipc')
        setImmediate(() => {
          child.emit('spawn')
          setImmediate(() => {
            if (outcome === 'ready') child.emit('message', 'ready')
            else child.emit('exit', outcome === 'handoff' ? 0 : 1)
          })
        })
        return child
      },
    })
    if (outcome === 'crash') await expect(opening).rejects.toThrow(/Try again/)
    else await expect(opening).resolves.toBeUndefined()
  }
})

test('a denied folder stops setup and gives advice without the private path', async () => {
  const { given, started } = launcher(undefined)
  given.checkHome = async () => {
    throw Object.assign(new Error('EPERM: scandir /Users/me/.ted-dev-demo'), { code: 'EPERM' })
  }
  await expect(openSampleData(given)).rejects.toThrow(
    /^Ted couldn’t access the sample projects\. Check folder permissions and try again\.$/,
  )
  expect(started).toHaveLength(0)
})

test('failed preparation or launch gives a safe next step', async () => {
  for (const { given, started } of [
    launcher(undefined, 1),
    launcher({ version: 1, complete: true }, 0, new Error('spawn /private/app failed')),
  ]) {
    await expect(openSampleData(given)).rejects.toThrow(
      /^Ted couldn’t open the sample projects\. Try again or continue setup without them\.$/,
    )
    expect(started).toHaveLength(1)
  }
})
