import { type SpawnOptions, spawn } from 'node:child_process'
import { type EventEmitter, once } from 'node:events'
import path from 'node:path'
import type { DemoManifest } from '@ted/daemon/demo'
import { type Edition, edition, identity, sampleHome, tedEnv } from '@ted/protocol'

export function sampleLaunchHome(
  env: NodeJS.ProcessEnv = process.env,
  which: Edition = edition,
): string {
  const home = tedEnv('TED_HOME', env, which)
  if (which === 'dev' && home && tedEnv('TED_SANDBOX', env) === '1') {
    return path.resolve(home, identity(which).sampleFolder)
  }
  return sampleHome(which, env)
}

export function sampleAppArgs(
  appPath: string,
  commandLine: Pick<Electron.CommandLine, 'hasSwitch' | 'getSwitchValue'>,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = [appPath]
  if (edition !== 'dev' || tedEnv('TED_ELECTRON_HIDDEN', env) !== '1') return args
  // Match the parent’s Electron mode inside Ted’s OS sandbox. The hidden
  // sample window needs a separate inspection port for the same preview.
  if (tedEnv('TED_SANDBOX_ELECTRON', env) === '1' && commandLine.hasSwitch('no-sandbox'))
    args.push('--no-sandbox')
  if (commandLine.getSwitchValue('ozone-platform') === 'headless')
    args.push('--ozone-platform=headless')
  if (commandLine.hasSwitch('remote-debugging-port')) args.push('--remote-debugging-port=0')
  return args
}

export interface SampleDataLauncher {
  home: string
  executable: string
  appArgs: string[]
  seedScript: string
  checkHome: (home: string) => Promise<DemoManifest | undefined>
  inheritedFdsEnv: () => NodeJS.ProcessEnv
  environment: (home: string) => NodeJS.ProcessEnv
  run?: (command: string, args: string[], options: SpawnOptions) => StartedProcess
}

export interface StartedProcess extends EventEmitter {
  unref: () => void
}

// Prepares the sample data in a process of its own when it isn’t ready, then opens it as a
// second Ted with its own home, window and daemon, so the person’s own Ted is never touched.
export async function openSampleData(launcher: SampleDataLauncher): Promise<void> {
  try {
    await prepareAndOpen(launcher)
  } catch (cause) {
    const denied =
      cause instanceof Error &&
      'code' in cause &&
      (cause.code === 'EPERM' || cause.code === 'EACCES')
    throw new Error(
      denied
        ? 'Ted couldn’t access the sample projects. Check folder permissions and try again.'
        : 'Ted couldn’t open the sample projects. Try again or continue setup without them.',
      { cause },
    )
  }
}

async function prepareAndOpen(launcher: SampleDataLauncher): Promise<void> {
  const run = launcher.run ?? spawn
  const environment = launcher.environment(launcher.home)
  const known = await launcher.checkHome(launcher.home)
  if (!known?.complete) {
    const seed = run(launcher.executable, [launcher.seedScript, ...(known ? ['--reset'] : [])], {
      env: { ...environment, ...launcher.inheritedFdsEnv(), ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    const [code] = await once(seed, 'exit')
    if (code !== 0) throw new Error('Sample preparation failed.')
  }
  const preview = edition === 'dev' && tedEnv('TED_ELECTRON_HIDDEN', environment) === '1'
  const opened = run(launcher.executable, launcher.appArgs, {
    env: { ...environment, ...launcher.inheritedFdsEnv() },
    detached: true,
    stdio: preview ? ['ignore', 'ignore', 'inherit', 'ipc'] : 'ignore',
  })
  await once(opened, 'spawn')
  opened.unref()
  if (preview) {
    // A second launch exits successfully after handing off to the open window.
    const signal = AbortSignal.timeout(30_000)
    const [result] = await Promise.race([
      once(opened, 'message', { signal }),
      once(opened, 'exit', { signal }),
    ])
    if (result !== 'ready' && result !== 0) throw new Error('Sample window failed to start.')
  }
}
