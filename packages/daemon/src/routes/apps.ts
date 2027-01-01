import {
  parseAppRef,
  parseDeviceRequest,
  parseRecordAppRequest,
  parseRestartAppRequest,
  parseStartAppRequest,
} from '@ted/protocol'
import { RequestError } from '../errors.ts'
import { jsonRoute, type Route } from './route.ts'

export const appRoutes: Route[] = [
  {
    method: 'GET',
    path: /^\/simulators$/,
    async handle(_, { tasks }) {
      return [200, tasks.simulators()]
    },
  },
  {
    method: 'GET',
    path: /^\/emulators$/,
    async handle(_, { tasks }) {
      return [200, tasks.emulators()]
    },
  },
  jsonRoute(parseAppRef, {
    method: 'POST',
    path: /^\/tasks\/([^/]+)\/apps\/show$/,
    async handle({ body: request, params: [ref = ''] }, { tasks }) {
      return [200, await tasks.showApp(ref, request)]
    },
  }),
  jsonRoute(parseAppRef, {
    method: 'POST',
    path: /^\/tasks\/([^/]+)\/apps\/screenshot$/,
    runToken: true,
    async handle({ body: request, params: [ref = ''], caller }, { tasks }) {
      return [200, await tasks.screenshotApp(ref, caller, request)]
    },
  }),
  jsonRoute(parseRecordAppRequest, {
    method: 'POST',
    path: /^\/tasks\/([^/]+)\/apps\/record$/,
    runToken: true,
    async handle({ body: request, params: [ref = ''], caller }, { tasks }) {
      return [200, await tasks.recordApp(ref, caller, request)]
    },
  }),
  {
    method: 'GET',
    path: /^\/tasks\/([^/]+)\/apps$/,
    runToken: true,
    async handle({ params: [ref = ''], caller }, { tasks }) {
      return [200, await tasks.listApps(ref, caller)]
    },
  },
  jsonRoute(parseStartAppRequest, {
    method: 'POST',
    path: /^\/tasks\/([^/]+)\/apps\/start$/,
    runToken: true,
    async handle({ body: request, params: [ref = ''], caller }, { tasks }) {
      return [200, await tasks.startApp(ref, caller, request)]
    },
  }),
  jsonRoute(parseAppRef, {
    method: 'POST',
    path: /^\/tasks\/([^/]+)\/apps\/stop$/,
    runToken: true,
    async handle({ body: request, params: [ref = ''], caller }, { tasks }) {
      return [200, await tasks.stopApp(ref, caller, request)]
    },
  }),
  jsonRoute(parseRestartAppRequest, {
    method: 'POST',
    path: /^\/tasks\/([^/]+)\/apps\/restart$/,
    async handle({ body: request, params: [ref = ''] }, { tasks }) {
      return [200, await tasks.restartApp(ref, request)]
    },
  }),
  {
    method: 'GET',
    path: /^\/tasks\/([^/]+)\/apps\/([^/]+)\/([^/]+)\/log$/,
    runToken: true,
    async handle({ params: [ref = '', repo = '', name = ''], caller }, { tasks }) {
      await tasks.listApps(ref, caller)
      return [200, await tasks.appLog(ref, { repo, name })]
    },
  },
  {
    method: 'GET',
    path: /^\/runs\/([^/]+)\/apps$/,
    runToken: true,
    async handle({ params: [runId = ''], caller }, { runApps }) {
      return [200, await runApps.list(runId, caller)]
    },
  },
  jsonRoute(parseStartAppRequest, {
    method: 'POST',
    path: /^\/runs\/([^/]+)\/apps\/start$/,
    runToken: true,
    async handle({ body: request, params: [runId = ''], caller }, { runApps }) {
      return [200, await runApps.start(runId, caller, request)]
    },
  }),
  jsonRoute(parseAppRef, {
    method: 'POST',
    path: /^\/runs\/([^/]+)\/apps\/stop$/,
    async handle({ body: request, params: [runId = ''], caller }, { runApps }) {
      return [200, await runApps.stop(runId, caller, request)]
    },
  }),
  jsonRoute(parseDeviceRequest, {
    method: 'POST',
    path: /^\/runs\/([^/]+)\/apps\/device$/,
    runToken: true,
    async handle({ body: request, params: [runId = ''], caller }, { tasks, runApps, store }) {
      if (caller.kind !== 'run' || caller.runId !== runId)
        throw new RequestError(403, 'A Run can reach only its own Apps')
      const taskId = store.getRun(runId)?.taskId
      if (taskId && !store.automations.firing(runId))
        return [200, await tasks.taskDeviceCommand(taskId, caller, request)]
      return [200, await runApps.device(runId, caller, request)]
    },
  }),
  jsonRoute(parseAppRef, {
    method: 'POST',
    path: /^\/runs\/([^/]+)\/apps\/show$/,
    async handle({ body: request, params: [runId = ''], caller }, { runApps }) {
      return [200, await runApps.show(runId, caller, request)]
    },
  }),
  {
    method: 'GET',
    path: /^\/runs\/([^/]+)\/apps\/([^/]+)\/([^/]+)\/log$/,
    runToken: true,
    async handle({ params: [runId = '', repo = '', name = ''], caller }, { runApps }) {
      return [200, await runApps.log(runId, caller, { repo, name })]
    },
  },
]
