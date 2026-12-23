import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  AppLog,
  AppRef,
  Attachment,
  BrowserRequest,
  BrowserResult,
  DeviceRequest,
  DeviceResult,
  StartAppRequest,
  TaskApp,
} from '@ted/protocol'
import { isLoopbackUrl } from '@ted/protocol'
import type { Checkouts } from '../automations/checkout.ts'
import { RequestError } from '../errors.ts'
import type { TedStore } from '../store/index.ts'
import type { Caller } from '../tasks/tasks.ts'
import type { Apps, AppTask } from './apps.ts'
import { createRunBrowsers } from './run-browser.ts'

export interface RunAppHooks {
  keep(id: string): boolean
  resolve(id: string, task: (id: string) => Promise<AppTask>): Promise<AppTask>
  changed(id: string): void
}

export interface RunApps extends RunAppHooks {
  list(runId: string, caller: Caller): Promise<TaskApp[]>
  start(runId: string, caller: Caller, app: StartAppRequest): Promise<TaskApp>
  stop(runId: string, caller: Caller, app: AppRef): Promise<TaskApp>
  show(runId: string, caller: Caller, app: AppRef): Promise<TaskApp>
  log(runId: string, caller: Caller, app: AppRef): Promise<AppLog>
  stopAll(runId: string): Promise<void>
  browser(runId: string, caller: Caller, request: BrowserRequest): Promise<BrowserResult>
  capture(runId: string, caller: Caller, hash: string): Attachment
  device(
    runId: string,
    caller: Caller & { kind: 'run' },
    request: DeviceRequest,
  ): Promise<DeviceResult>
  close(): void
}

export function createRunApps(options: {
  store: TedStore
  checkouts: Checkouts
  ready: Promise<void>
  apps: () => Apps
  dir: string
  env: () => NodeJS.ProcessEnv
  automationUploads: Set<string>
  saveAttachment?: (file: string, name: string, mediaType: string) => Promise<Attachment>
}): RunApps {
  const { store, checkouts, ready, apps, dir, automationUploads } = options
  const runBrowsers = createRunBrowsers({
    dir,
    env: options.env,
    lowPriority: () => store.settings().lowPriorityWork,
  })
  const keep = (id: string) => store.automations.firing(id)?.state === 'started'

  function requireLive(runId: string) {
    if (!keep(runId) || store.getRun(runId)?.state === 'finished')
      throw new RequestError(409, 'This Run has ended')
  }

  function requireControl(runId: string) {
    requireLive(runId)
    if (store.newWorkHold() !== undefined) throw new RequestError(507, 'New work is on hold')
  }

  async function saveRunCapture(runId: string, file: string, app: string): Promise<Attachment> {
    if (!options.saveAttachment) throw new RequestError(503, 'Ted can’t save files here')
    const attachment = await options
      .saveAttachment(file, `${app} screenshot.png`, 'image/png')
      .finally(() => rm(file, { force: true }))
    store.automations.recordBrowserCapture(runId, attachment)
    await store.persisted()
    automationUploads.add(`${runId}:${attachment.hash}`)
    return attachment
  }

  async function ownedRun(runId: string, caller: Caller): Promise<void> {
    if (caller.kind === 'run' && caller.runId !== runId) {
      throw new RequestError(403, 'A Run can reach only its own Apps')
    }
    await ready
    if (!checkouts.get(runId)) {
      throw new RequestError(404, 'This Run has no checkout, so it has no Apps')
    }
  }

  return {
    keep,
    async resolve(id, task) {
      if (!store.getTask(id) && store.automations.firing(id)) {
        await ready
        if (checkouts.get(id)) return checkouts.appTask(id)
      }
      return task(id)
    },
    changed(runId) {
      if (!runBrowsers.opened(runId)) return
      void apps()
        .list(runId)
        .then(
          (list) => runBrowsers.appsChanged(runId, list),
          () => runBrowsers.close(runId),
        )
    },
    close() {
      runBrowsers.closeAll()
    },
    async list(runId, caller) {
      await ownedRun(runId, caller)
      return apps().list(runId)
    },
    async start(runId, caller, { shutDown: _, reason: __, ...app }) {
      await ownedRun(runId, caller)
      if (caller.kind !== 'run')
        throw new RequestError(403, 'Only the Automation’s Run starts its Apps')
      requireLive(runId)
      return apps().start(runId, app, 'automation', { runId })
    },
    async stop(runId, caller, app) {
      await ownedRun(runId, caller)
      return apps().stop(runId, app)
    },
    async show(runId, caller, app) {
      await ownedRun(runId, caller)
      return apps().show(runId, app)
    },
    async log(runId, caller, app) {
      await ownedRun(runId, caller)
      return apps().log(runId, app)
    },
    stopAll(runId) {
      runBrowsers.close(runId)
      return apps().stopTask(runId)
    },
    async browser(runId, caller, request) {
      await ownedRun(runId, caller)
      if (caller.kind !== 'run')
        throw new RequestError(403, 'Only the Automation’s Run uses its browser')
      requireControl(runId)
      const selected = request.app ?? runBrowsers.opened(runId)
      if (!selected) throw new RequestError(409, 'Open an App with ted browser open first')
      const matches = (await apps().list(runId)).filter(
        (a) =>
          a.name === selected.name && (selected.repo === undefined || a.repo === selected.repo),
      )
      const shown = matches.length === 1 ? matches[0] : undefined
      if (!shown) throw new RequestError(409, 'Choose a running App this Run started, and its repo')
      const web = shown.kind === 'web' && !!shown.url && isLoopbackUrl(shown.url)
      const desktop =
        shown.kind === 'command' &&
        shown.electron === true &&
        !!shown.port &&
        shown.startedBy !== 'human'
      if (shown.state !== 'running' || shown.removed || !(web || desktop))
        throw new RequestError(
          409,
          'Choose a running web or Electron App this Run started, and its repo',
        )
      const { capture, ...result } = await runBrowsers.command(runId, shown, request)
      if (!capture) return result
      if (!options.saveAttachment) throw new RequestError(503, 'Ted can’t save files here')
      const file = path.join(dir, `capture-${randomUUID()}.png`)
      await writeFile(file, capture, { mode: 0o600 })
      return { ...result, attachment: await saveRunCapture(runId, file, shown.name) }
    },
    async device(runId, caller, request) {
      await ownedRun(runId, caller)
      if (request.action === 'pair')
        throw new RequestError(403, 'Only a Validate Task Lead can send a pairing code')
      requireControl(runId)
      if (request.action !== 'screenshot') return { text: await apps().control(runId, request) }
      if (!options.saveAttachment) throw new RequestError(503, 'Ted can’t save files here')
      const { file, app } = await apps().screenshot(runId, request.app)
      const attachment = await saveRunCapture(runId, file, app.name)
      return { text: `Took a screenshot of ${app.name}.`, attachment }
    },
    capture(runId, caller, hash) {
      if (caller.kind === 'run' && caller.runId !== runId)
        throw new RequestError(403, 'A Run can reach only its own browser')
      const capture = store.automations
        .browserCaptures([runId])
        .get(runId)
        ?.find((c) => c.hash === hash)
      if (!capture) throw new RequestError(404, 'No browser capture on this Run')
      return capture
    },
  }
}
