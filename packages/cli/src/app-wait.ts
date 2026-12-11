import { setTimeout as sleep } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import type { TaskApp } from '@ted/protocol'

type WaitApp = Pick<
  TaskApp,
  | 'name'
  | 'state'
  | 'kind'
  | 'waitingOn'
  | 'asking'
  | 'building'
  | 'simulator'
  | 'deviceWait'
  | 'previewStep'
> &
  Partial<Pick<TaskApp, 'repo'>>

export interface AppWait {
  line: string
  still: string
  log?: { repo: string; name: string }
}

export function appWait(
  app: WaitApp,
  automationRun: boolean,
  pending = false,
): AppWait | undefined {
  const wait = knownWait(app, automationRun)
  if (wait !== undefined || !pending || app.state === 'running') return wait
  return { line: `Starting ${app.name}…`, still: `Still starting ${app.name}` }
}

function knownWait(app: WaitApp, automationRun: boolean): AppWait | undefined {
  const name = app.name
  const own = app.repo === undefined ? undefined : { repo: app.repo, name }
  const step = app.previewStep
  if (step !== undefined) {
    const doing =
      step.step === 'setup'
        ? 'preparing the desktop preview'
        : step.step === 'relay'
          ? 'starting the local relay'
          : 'starting the desktop preview'
    return {
      line: `${capital(doing)} for ${name}…`,
      still: `Still ${doing} for ${name}`,
      ...(step.app !== undefined && { log: step.app }),
    }
  }
  if (app.building === true) {
    const on = app.simulator === undefined ? '' : ` on ${app.simulator.device}`
    return {
      line: `Waiting for ${name} to finish building and launch${on}…`,
      still: `Still building ${name}`,
      ...(own && { log: own }),
    }
  }
  if (app.state === 'starting') {
    return { line: `Starting ${name}…`, still: `Still starting ${name}`, ...(own && { log: own }) }
  }
  if (app.state !== 'waiting') return undefined
  if (app.waitingOn !== undefined) {
    const other = `${app.waitingOn.displayId}’s ${app.waitingOn.app}`
    return {
      line: `Waiting for ${other} to finish building…`,
      still: `Still waiting for ${other} to finish building`,
    }
  }
  const device = app.kind === 'android-emulator' ? 'emulator' : 'simulator'
  if (automationRun) {
    return {
      line: `Waiting for ${article(device)} ${device} slot to free up…`,
      still: `Still waiting for ${article(device)} ${device} slot`,
    }
  }
  if (app.asking === true) {
    return {
      line: 'Every simulator and emulator slot is taken, so Ted asked the human which one to shut down. Waiting for an answer…',
      still: `Still waiting for the human to free a slot for ${name}`,
    }
  }
  const wait = app.deviceWait?.kind
  if (wait === 'device') {
    return {
      line: `Waiting for a free ${device} slot for ${name}…`,
      still: `Still waiting for a free ${device} slot for ${name}`,
    }
  }
  if (wait === 'busy') {
    return {
      line: `Waiting to start ${name} until this computer is less busy…`,
      still: `Still waiting to start ${name} while this computer is busy`,
    }
  }
  if (wait === 'line') {
    return {
      line: `Waiting for the Apps ahead of ${name} in line…`,
      still: `Still waiting for the Apps ahead of ${name} in line`,
    }
  }
  return undefined
}

export function appWaitLine(app: WaitApp, automationRun: boolean): string | undefined {
  return appWait(app, automationRun)?.line
}

export function waitReporter(now: () => number, everyMs = 60_000) {
  let shown: string | undefined
  let since = 0
  let beats = 0
  return (wait: AppWait | undefined): { line: string } | { minutes: number } | undefined => {
    if (wait === undefined) {
      shown = undefined
      return undefined
    }
    if (wait.line !== shown) {
      shown = wait.line
      since = now()
      beats = 0
      return { line: wait.line }
    }
    const minutes = Math.floor((now() - since) / everyMs)
    if (minutes <= beats) return undefined
    beats = minutes
    return { minutes }
  }
}

export async function whilePending<T>(
  work: Promise<T>,
  everyMs: number,
  tick: () => Promise<void>,
): Promise<T> {
  let settled = false
  const watched = work.finally(() => {
    settled = true
  })
  const done = watched.then(
    () => undefined,
    () => undefined,
  )
  while (!settled) {
    await Promise.race([done, sleep(everyMs)])
    if (!settled) await tick()
  }
  return watched
}

export function stillLine(wait: AppWait, minutes: number, log?: string): string {
  const tail = log === undefined ? undefined : lastLogLine(log)
  return `${wait.still} (${minutes} min)${tail === undefined ? '' : `: ${tail}`}`
}

export function lastLogLine(text: string, max = 120): string | undefined {
  const last = text
    .split(/\r\n|\r|\n/)
    .map((line) => stripVTControlCharacters(line).trim())
    .findLast((line) => line !== '')
  if (last === undefined) return undefined
  const chars = [...last]
  return chars.length <= max ? last : `${chars.slice(0, max - 1).join('')}…`
}

function capital(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

function article(word: string): string {
  return /^[aeiou]/.test(word) ? 'an' : 'a'
}
