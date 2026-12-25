import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  type AppLog,
  type Factory,
  type Task,
  type TaskApp,
  type ThreadEvent,
  tedPaths,
} from '@ted/protocol'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { appAccess, electronEnv, servedPorts } from '../src/apps/apps.ts'
import { type RunningDaemon, startDaemon } from '../src/index.ts'
import { tryLock } from '../src/lock.ts'
import { loadRunTokens } from '../src/run-token.ts'
import {
  api,
  assistantTexts,
  commitToOrigin,
  killAppHosts,
  killRunHosts,
  makeOriginRepo,
  makeTempHome,
  stubClaudePath,
  waitUntil,
} from './helpers.ts'
import { approveAppsOutsideSandboxBy } from './support/outside-sandbox-approvals.ts'
import { skipInsideTedSandbox } from './support/ted-sandbox.ts'

const execFileAsync = promisify(execFile)
const stubApp = fileURLToPath(new URL('./fixtures/stub-app.ts', import.meta.url))
const runStub = `"'${process.execPath}' '${stubApp}'"`

let home: string
let cleanup: () => Promise<void>
let scratch: string
let origin: string
let daemon: RunningDaemon | undefined
let blocker: net.Server | undefined

beforeEach(async () => {
  ;({ home, cleanup } = await makeTempHome())
  scratch = await mkdtemp(path.join(tmpdir(), 'ted-apps-'))
  origin = await makeOriginRepo(scratch)
})

afterEach(async () => {
  await daemon?.stop()
  daemon = undefined
  await new Promise<void>((resolve) => (blocker ? blocker.close(() => resolve()) : resolve()))
  blocker = undefined
  await killAppHosts(home)
  await killRunHosts(home)
  await cleanup()
  await rm(scratch, { recursive: true, force: true })
})

async function start(logBytes?: number, hostStartMs?: number) {
  daemon = await startDaemon({
    home,
    version: '9.9.9',
    claudeBin: stubClaudePath,
    apps: {
      pollMs: 50,
      readyTimeoutMs: 20_000,
      stopGraceMs: 3_000,
      ...(logBytes !== undefined && { logBytes }),
      ...(hostStartMs !== undefined && { hostStartMs }),
    },
  })
  const client = api(daemon.port, { appKey: daemon.appToken })
  const ok = async <T>(method: string, route: string, body?: unknown): Promise<T> => {
    const res = await client.call(method, route, body)
    if (res.status >= 300) throw new Error(`${method} ${route}: ${JSON.stringify(res.body)}`)
    return res.body as T
  }
  return { ...client, ok }
}

type Client = Awaited<ReturnType<typeof start>>

test('Run App routes check the device caller before reporting a missing checkout', async () => {
  const client = await start()
  const route = '/runs/missing/apps'
  const missing = { status: 404, body: { error: 'This Run has no checkout, so it has no Apps' } }
  expect(await client.call('GET', route)).toEqual(missing)
  expect(await client.call('GET', `${route}/widgets/Web/log`)).toEqual(missing)
  for (const action of ['start', 'show', 'stop']) {
    expect(await client.call('POST', `${route}/${action}`, { name: 'Web' })).toEqual(missing)
  }
  expect(
    await client.call('POST', `${route}/device`, { action: 'screen', app: { name: 'Phone' } }),
  ).toEqual({
    status: 403,
    body: { error: 'A Run can reach only its own Apps' },
  })
})

async function selfSignedCertificate(): Promise<Record<string, string>> {
  const folder = await mkdtemp(path.join(scratch, 'tls-'))
  await execFileAsync('/usr/bin/openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-keyout',
    path.join(folder, 'key.pem'),
    '-out',
    path.join(folder, 'cert.pem'),
  ])
  return {
    'tls/key.pem': await readFile(path.join(folder, 'key.pem'), 'utf8'),
    'tls/cert.pem': await readFile(path.join(folder, 'cert.pem'), 'utf8'),
  }
}

const appsYaml = (extra = '') =>
  [
    'version: 1',
    'order: [intake, work, merge]',
    'repos:',
    '  - name: widgets',
    '    worktree:',
    '      env:',
    '        GREETING: hello',
    '    apps:',
    '      - name: Web',
    `        run: ${runStub}`,
    `        url: "http://localhost:\${PORT}"`,
    '        ready: url',
    '        env:',
    `          API_URL: "\${TED_APP_API_URL}/v1"`,
    '      - name: API',
    '        kind: command',
    `        run: ${runStub}`,
    '      - name: Crashy',
    `        run: ${runStub}`,
    '        env:',
    '          STUB_APP_CRASH_AFTER_MS: "400"',
    extra,
  ].join('\n')

async function taskWithWorktree(client: Client, title = '{"steps": [{"endTurn": true}]}') {
  const task = await unapprovedTaskWithWorktree(client, title)
  await approveAppsOutsideSandboxBy(client, task)
  return task
}

async function unapprovedTaskWithWorktree(
  client: Client,
  title = '{"steps": [{"endTurn": true}]}',
) {
  await client.ok<Factory>('POST', '/dev/factories', { repo: origin, key: 'NB' })
  const task = await client.ok<Task>('POST', '/tasks', { title, factory: 'NB' })
  await client.ok('POST', `/tasks/${task.id}/start`)
  await waitUntil(async () => {
    const current = (await client.ok<Task[]>('GET', '/tasks')).find((t) => t.id === task.id)
    return current?.leadRunId
  }, 'the Task Lead Run')
  return task
}

const apps = (client: Client, task: Task) => client.ok<TaskApp[]>('GET', `/tasks/${task.id}/apps`)

const appNamed = async (client: Client, task: Task, name: string) =>
  (await apps(client, task)).find((a) => a.name === name)

const waitForState = (client: Client, task: Task, name: string, state: TaskApp['state']) =>
  waitUntil(async () => {
    const app = await appNamed(client, task, name)
    return app?.state === state ? app : undefined
  }, `${name} to be ${state}`)

const events = (client: Client, task: Task) =>
  client.ok<ThreadEvent[]>('GET', `/tasks/${task.id}/events`)

const eventText = async (client: Client, task: Task, text: string) =>
  waitUntil(
    async () => (await events(client, task)).find((e) => e.text === text),
    `the thread event “${text}”`,
  )

function fetchJson(url: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = ''
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => resolve(JSON.parse(body) as Record<string, unknown>))
      })
      .once('error', reject)
  })
}

const answers = (url: string) =>
  fetchJson(url).then(
    () => true,
    () => false,
  )

describe('Apps', () => {
  test('▶ starts a Web App on a free loopback port with the Task’s App variables, ted run-app reuses it, and a crash shows as a thread event', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    const marker = path.join(scratch, 'go')
    const client = await start()
    const task = await taskWithWorktree(
      client,
      JSON.stringify({
        steps: [
          { waitFor: marker },
          { run: ['ted', 'run-app', 'Web'] },
          { run: ['printenv', 'TED_APP_WEB_PORT'] },
          { endTurn: true },
        ],
      }),
    )

    const listed = await apps(client, task)
    expect(listed.map((a) => [a.repo, a.name, a.kind, a.state])).toEqual([
      ['widgets', 'Web', 'web', 'stopped'],
      ['widgets', 'API', 'command', 'stopped'],
      ['widgets', 'Crashy', 'web', 'stopped'],
    ])

    const started = await client.ok<TaskApp>('POST', `/tasks/${task.id}/apps/start`, {
      name: 'Web',
    })
    expect(started.state).toBe('starting')
    const port = started.port as number
    expect(started.url).toBe(`http://localhost:${port}`)
    const running = await waitForState(client, task, 'Web', 'running')
    expect(running.startedBy).toBe('human')
    const api = await client.ok<TaskApp>('POST', `/tasks/${task.id}/apps/start`, {
      repo: 'widgets',
      name: 'API',
    })
    expect(api.state).toBe('running')
    expect(api.url).toBeUndefined()

    const seen = await fetchJson(`http://127.0.0.1:${port}/`)
    expect(seen).toMatchObject({
      port: String(port),
      greeting: 'hello',
      apiUrl: `http://localhost:${api.port}/v1`,
      webPort: String(port),
      task: 'NB-1',
      run: null,
      home: null,
    })
    await eventText(client, task, `You started Web · localhost:${port}`)

    await writeFile(marker, '')
    const lead = await waitUntil(async () => {
      const current = (await client.ok<Task[]>('GET', '/tasks')).find((t) => t.id === task.id)
      return current?.leadRunId
    }, 'the lead')
    const results = await waitUntil(async () => {
      const texts = assistantTexts((await client.getRun(lead)).conversation)
      return texts.length >= 2
        ? texts.map((t) => JSON.parse(t) as { code: number; stdout: string })
        : undefined
    }, 'the Task Lead’s commands')
    expect(results[0]?.code).toBe(0)
    expect(results[0]?.stdout).toContain(`Web is running at http://localhost:${port}`)
    expect(results[1]?.stdout).toBe(`${port}\n`)
    const again = await appNamed(client, task, 'Web')
    expect(again?.startedAt).toBe(running.startedAt)
    expect((await fetchJson(`http://127.0.0.1:${port}/`)).pid).toBe(seen.pid)

    const log = await client.ok<AppLog>('GET', `/tasks/${task.id}/apps/widgets/Web/log`)
    expect(log.text).toContain(`$ '${process.execPath}' '${stubApp}'`)
    expect(log.text).toContain(`stub app listening on ${port}`)

    await client.ok('POST', `/tasks/${task.id}/apps/restart`, { name: 'Web' })
    await eventText(client, task, `You restarted Web · localhost:${port}`)
    await waitForState(client, task, 'Web', 'running')
    expect((await fetchJson(`http://127.0.0.1:${port}/`)).pid).not.toBe(seen.pid)

    const stopped = await client.ok<TaskApp>('POST', `/tasks/${task.id}/apps/stop`, {
      name: 'Web',
    })
    expect(stopped.state).toBe('stopped')
    expect(await answers(`http://127.0.0.1:${port}/`)).toBe(false)
    await eventText(client, task, 'You stopped Web')

    await client.ok('POST', `/tasks/${task.id}/apps/start`, { name: 'Crashy' })
    const crashed = await waitForState(client, task, 'Crashy', 'exited')
    expect(crashed.exitCode).toBe(3)
    await eventText(client, task, 'Crashy exited with code 3')
  })

  test('a taken fixed port fails with a clear message, and an App’s log keeps only its last bytes', async () => {
    const server = net.createServer()
    blocker = server
    const taken = await new Promise<number>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)),
    )
    await commitToOrigin(scratch, {
      '.ted/workflow.yaml': appsYaml(
        [
          '      - name: Fixed',
          `        port: ${taken}`,
          `        run: ${runStub}`,
          '      - name: Chatty',
          `        run: ${runStub}`,
          '        env:',
          '          STUB_APP_LINES: "3000"',
          '      - name: Secure',
          `        run: ${runStub}`,
          `        url: "https://localhost:\${PORT}"`,
          '        ready: url',
          '        env:',
          '          STUB_APP_TLS_KEY: tls/key.pem',
          '          STUB_APP_TLS_CERT: tls/cert.pem',
        ].join('\n'),
      ),
      ...(await selfSignedCertificate()),
    })
    const client = await start(4096)
    const task = await taskWithWorktree(client)

    const res = await client.call('POST', `/tasks/${task.id}/apps/start`, { name: 'Fixed' })
    expect(res.status).toBe(409)
    expect((res.body as { error: string }).error).toBe(
      `Port ${taken} is taken, so Ted couldn’t start Fixed. Stop whatever uses it, or remove \`port:\` from the App in workflow.yaml.`,
    )
    expect(await appNamed(client, task, 'Fixed')).toMatchObject({
      state: 'failed',
      problem: `port ${taken} is taken`,
    })
    await eventText(client, task, `Fixed couldn’t start: port ${taken} is taken`)

    await client.ok('POST', `/tasks/${task.id}/apps/start`, { name: 'Chatty' })
    await waitForState(client, task, 'Chatty', 'running')

    const log = await waitUntil(async () => {
      const found = await client.ok<AppLog>('GET', `/tasks/${task.id}/apps/widgets/Chatty/log`)
      return found.text.includes('line 03000') ? found : undefined
    }, 'the last line in the log')
    const dir = path.join(home, 'apps', task.id, 'widgets', 'chatty')
    const sizes = await Promise.all(
      ['app.log', 'app.log.1'].map((f) => stat(path.join(dir, f)).then((s) => s.size)),
    )
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(4096)
    expect(log.truncated).toBe(true)
    expect(log.text).not.toContain('line 00001')

    await client.ok('POST', `/tasks/${task.id}/apps/start`, { name: 'Secure' })
    const untrusted =
      'it answered over HTTPS with a certificate this Mac doesn’t trust (self-signed certificate). Use a certificate from a trusted authority, such as one made with mkcert, or serve the App over http.'
    expect(await waitForState(client, task, 'Secure', 'failed')).toMatchObject({
      problem: untrusted,
    })
    await eventText(client, task, `Secure couldn’t start: ${untrusted}`)
  })

  test('an App whose host doesn’t start shows as failed, and starting it again starts it', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    const client = await start(undefined, 3_000)
    const task = await taskWithWorktree(client)
    const dir = path.join(home, 'apps', task.id, 'widgets', 'api')
    await mkdir(dir, { recursive: true })
    const held = tryLock(path.join(dir, 'host.lock'))
    if (!held) throw new Error('could not hold the App’s host lock')

    const res = await client.call('POST', `/tasks/${task.id}/apps/start`, { name: 'API' })
    held.release()
    const problem = 'Ted’s App host didn’t start within 3 seconds'
    expect(res.status).toBe(409)
    expect((res.body as { error: string }).error).toBe(`Ted couldn’t start API: ${problem}`)
    expect(await appNamed(client, task, 'API')).toMatchObject({ state: 'failed', problem })
    await eventText(client, task, `API couldn’t start: ${problem}`)

    const again = await client.ok<TaskApp>('POST', `/tasks/${task.id}/apps/start`, {
      name: 'API',
    })
    expect(again.state).toBe('running')
    await waitUntil(
      async () => (await events(client, task)).find((e) => e.text.startsWith('You started API')),
      'the thread event for the second start',
    )
  })

  test('a Run starts only its own Task’s Apps, only the human restarts them, another Task’s Run can’t stop them, and the human’s ▶ asks first until they choose Always for that App in this Factory, which a Run can’t choose', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    const client = await start()
    const task = await unapprovedTaskWithWorktree(client)
    const asRun = api(
      daemon?.port ?? 0,
      (await loadRunTokens(tedPaths(home).runTokenKey)).issue('run-1'),
    )

    const res = await asRun.call('POST', `/tasks/${task.id}/apps/start`, { name: 'Web' })
    expect(res.status).toBe(403)
    expect((await asRun.call('POST', `/tasks/${task.id}/apps/stop`, { name: 'Web' })).status).toBe(
      403,
    )
    expect(
      (await asRun.call('POST', `/tasks/${task.id}/apps/restart`, { name: 'Web' })).status,
    ).toBe(403)
    expect((await apps(client, task)).every((a) => a.state === 'stopped')).toBe(true)

    expect((await appNamed(client, task, 'API'))?.confirmOutsideSandbox).toBe(true)
    const lead = (await client.ok<Task[]>('GET', '/tasks')).find((t) => t.id === task.id)?.leadRunId
    const asLead = api(
      daemon?.port ?? 0,
      (await loadRunTokens(tedPaths(home).runTokenKey)).issue(lead ?? ''),
    )
    expect(
      (await asLead.call('POST', `/tasks/${task.id}/apps/restart`, { name: 'Web' })).status,
      'the Task’s own Run asks to restart',
    ).toBe(403)
    const approval = (await appNamed(client, task, 'API'))?.outsideSandboxApproval
    expect(approval).toEqual({
      repo: 'widgets',
      app: 'API',
      declaration: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    const refused = await asLead.call('PATCH', '/settings', {
      appsOutsideSandbox: { [task.factoryId]: [approval] },
    })
    expect(refused.status).toBe(403)
    expect((await appNamed(client, task, 'API'))?.confirmOutsideSandbox).toBe(true)
    await client.ok('PATCH', '/settings', { appsOutsideSandbox: { [task.factoryId]: [approval] } })
    expect((await appNamed(client, task, 'API'))?.confirmOutsideSandbox).toBeUndefined()
    expect((await appNamed(client, task, 'Web'))?.confirmOutsideSandbox).toBe(true)
  })

  test('the Task Lead stops any of its Task’s Apps, the Thread says so, and another Task’s Lead can’t', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    const client = await start()
    const task = await taskWithWorktree(client)
    const other = await client.ok<Task>('POST', '/tasks', {
      title: '{"steps": [{"endTurn": true}]}',
      factory: 'NB',
    })
    await client.ok('POST', `/tasks/${other.id}/start`)
    const leadOf = (id: string) =>
      waitUntil(async () => {
        const current = (await client.ok<Task[]>('GET', '/tasks')).find((t) => t.id === id)
        return current?.leadRunId
      }, 'the Task Lead Run')
    const tokens = await loadRunTokens(tedPaths(home).runTokenKey)
    const asLead = api(daemon?.port ?? 0, tokens.issue(await leadOf(task.id)))
    const asOtherLead = api(daemon?.port ?? 0, tokens.issue(await leadOf(other.id)))

    await client.ok('POST', `/tasks/${task.id}/apps/start`, { name: 'Web' })
    await waitForState(client, task, 'Web', 'running')

    const refused = await asOtherLead.call('POST', `/tasks/${task.id}/apps/stop`, { name: 'Web' })
    expect(refused.status).toBe(403)
    expect((await appNamed(client, task, 'Web'))?.state).toBe('running')

    const res = await asLead.call('POST', `/tasks/${task.id}/apps/stop`, { name: 'Web' })
    expect(res.status).toBe(200)
    expect((res.body as TaskApp).state).toBe('stopped')
    await eventText(client, task, 'Task Lead stopped Web')
    expect((await events(client, task)).some((e) => e.text === 'You stopped Web')).toBe(false)
  }, 90_000)

  test('an Always approval for an older declaration of the App, or a name-only one, asks again, and ▶ runs it only with the declaration the human confirmed', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    const client = await start()
    const task = await unapprovedTaskWithWorktree(client)
    const approval = (await appNamed(client, task, 'API'))?.outsideSandboxApproval
    if (approval === undefined) throw new Error('API carries no approval to save')

    const older = { ...approval, declaration: '0'.repeat(64) }
    await client.ok('PATCH', '/settings', { appsOutsideSandbox: { [task.factoryId]: [older] } })
    expect(await appNamed(client, task, 'API')).toMatchObject({
      confirmOutsideSandbox: true,
      outsideSandboxApproval: approval,
    })

    const nameOnly = await client.call('PATCH', '/settings', {
      appsOutsideSandbox: { [task.factoryId]: ['API'] },
    })
    expect(nameOnly.status).toBe(400)
    expect((await appNamed(client, task, 'API'))?.confirmOutsideSandbox).toBe(true)

    const unconfirmed =
      'Ted didn’t start API: running it outside the sandbox needs your confirmation for its current command. Start it again and confirm.'
    for (const [action, body] of [
      ['start', { name: 'API' }],
      ['start', { name: 'API', declaration: older.declaration }],
      ['restart', { name: 'API' }],
      ['restart', { name: 'API', declaration: older.declaration }],
    ] as const) {
      const res = await client.call('POST', `/tasks/${task.id}/apps/${action}`, body)
      expect(res.status, `${action} ${JSON.stringify(body)}`).toBe(409)
      expect(res.body).toMatchObject({ error: unconfirmed })
    }
    expect((await appNamed(client, task, 'API'))?.state).toBe('stopped')

    await client.ok('POST', `/tasks/${task.id}/apps/start`, {
      name: 'API',
      declaration: approval.declaration,
    })
    await waitForState(client, task, 'API', 'running')
    await client.ok('POST', `/tasks/${task.id}/apps/restart`, {
      name: 'API',
      declaration: approval.declaration,
    })
    await waitForState(client, task, 'API', 'running')
  }, 90_000)

  test('▶ runs an App whose saved Always approval matches its declaration without a confirmation', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    const client = await start()
    const task = await taskWithWorktree(client)
    expect((await appNamed(client, task, 'API'))?.confirmOutsideSandbox).toBeUndefined()
    await client.ok('POST', `/tasks/${task.id}/apps/start`, { name: 'API' })
    await waitForState(client, task, 'API', 'running')
  })

  test('a running App removed from the settings stays listed and stoppable, and ted run-app stops waiting for it', async () => {
    const slow = ['      - name: Slow', '        run: "sleep 60"'].join('\n')
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml(slow) })
    const client = await start()
    const task = await taskWithWorktree(
      client,
      JSON.stringify({ steps: [{ run: ['ted', 'run-app', 'Slow'] }, { endTurn: true }] }),
    )
    await waitForState(client, task, 'Slow', 'starting')

    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    await execFileAsync('git', ['fetch', '-q', 'origin'], {
      cwd: path.join(home, 'worktrees', 'NB-1', 'widgets'),
    })

    const removed = await appNamed(client, task, 'Slow')
    expect(removed).toMatchObject({ state: 'starting', removed: true })
    const lead = await waitUntil(async () => {
      const current = (await client.ok<Task[]>('GET', '/tasks')).find((t) => t.id === task.id)
      return current?.leadRunId
    }, 'the lead')
    const [result] = await waitUntil(async () => {
      const texts = assistantTexts((await client.getRun(lead)).conversation)
      return texts.length >= 1 ? texts.map((t) => JSON.parse(t) as { code: number }) : undefined
    }, 'ted run-app to give up')
    expect(result?.code).toBe(1)
    expect(JSON.stringify(result)).toContain(
      'Slow was removed from the Factory’s settings while Ted waited for it',
    )

    const stopped = await client.ok<TaskApp>('POST', `/tasks/${task.id}/apps/stop`, {
      name: 'Slow',
    })
    expect(stopped.state).toBe('stopped')
    expect(await appNamed(client, task, 'Slow')).toBeUndefined()
  })

  test('an App survives a daemon restart, and archiving the Task stops it', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    let client = await start()
    const task = await taskWithWorktree(client)
    await client.ok('POST', `/tasks/${task.id}/apps/start`, { name: 'Web' })
    const running = await waitForState(client, task, 'Web', 'running')
    const url = `http://127.0.0.1:${running.port}/`
    const pid = (await fetchJson(url)).pid

    await daemon?.stop()
    daemon = undefined
    expect((await fetchJson(url)).pid).toBe(pid)
    client = await start()
    expect(await appNamed(client, task, 'Web')).toMatchObject({
      state: 'running',
      port: running.port,
      startedAt: running.startedAt,
    })

    await client.ok('POST', `/tasks/${task.id}/archive`)

    await waitUntil(async () => !(await answers(url)), 'the App to stop')
    await waitUntil(
      async () =>
        !(await readdir(path.join(home, 'apps')).catch((): string[] => [])).includes(task.id),
      'the App folder to be removed',
    )
  })

  test('a Run of the Task gets every App’s port and URL', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    const client = await start()
    const task = await taskWithWorktree(
      client,
      JSON.stringify({
        steps: [
          {
            run: [
              'sh',
              '-c',
              'printf "%s\\n" "$TED_APP_WEB_URL" "$TED_APP_API_PORT" "$TED_APP_CRASHY_PORT"',
            ],
          },
          { endTurn: true },
        ],
      }),
    )
    const lead = await waitUntil(async () => {
      const current = (await client.ok<Task[]>('GET', '/tasks')).find((t) => t.id === task.id)
      return current?.leadRunId
    }, 'the lead')
    const [result] = await waitUntil(
      async () => {
        const texts = assistantTexts((await client.getRun(lead)).conversation)
        return texts.length >= 1 ? texts.map((t) => JSON.parse(t) as { stdout: string }) : undefined
      },
      'the Task Lead to report its App environment',
      40_000,
    )
    const [webUrl, apiPort, crashyPort] = (result?.stdout ?? '').trim().split('\n')
    expect(Number(apiPort)).toBeGreaterThan(0)
    expect(new Set([webUrl, apiPort, crashyPort]).size).toBe(3)
    const started = await client.ok<TaskApp>('POST', `/tasks/${task.id}/apps/start`, {
      name: 'API',
    })
    expect(String(started.port)).toBe(apiPort)
    expect((await stat(path.join(home, 'apps', task.id, 'ports.json'))).isFile()).toBe(true)
  }, 60_000)
})

describe('the Apps’ sandbox', () => {
  const fixtures = path.dirname(stubApp)
  const readsStub = (yaml: string) => `sandbox_reads: [${JSON.stringify(fixtures)}]\n${yaml}`
  const toucher = (files: string) =>
    [
      '      - name: Toucher',
      '        kind: command',
      `        run: ${runStub}`,
      '        env:',
      `          STUB_APP_TOUCH: "${files}"`,
    ].join('\n')

  const logOf = (client: Client, task: Task, line: string) =>
    waitUntil(async () => {
      const found = await client.ok<AppLog>('GET', `/tasks/${task.id}/apps/widgets/Toucher/log`)
      return found.text.includes(line) ? found.text : undefined
    }, `“${line}” in the App log`)

  test.runIf(process.platform === 'darwin')(
    'an App ted run-app starts writes its worktree but not TED_HOME',
    async (context) => {
      skipInsideTedSandbox(context)
      const planted = path.join(home, 'planted')
      await commitToOrigin(scratch, {
        '.gitignore': 'stub-*\n',
        '.ted/workflow.yaml': readsStub(appsYaml(toucher(`${planted}:stub-inside`))),
      })
      const client = await start()
      const task = await taskWithWorktree(
        client,
        JSON.stringify({ steps: [{ run: ['ted', 'run-app', 'Toucher'] }, { endTurn: true }] }),
      )
      const text = await logOf(client, task, 'stub-inside')
      expect(text).toContain(`refused ${planted}`)
      expect(text).toContain('wrote stub-inside')
      await expect(stat(planted)).rejects.toThrow()
    },
  )

  test.runIf(process.platform === 'darwin')(
    'the human’s ▶ restarts an App a Run started sandboxed, outside the sandbox',
    async (context) => {
      skipInsideTedSandbox(context)
      const outside = path.join(scratch, 'outside')
      await commitToOrigin(scratch, {
        '.ted/workflow.yaml': readsStub(appsYaml(toucher(outside))),
      })
      const client = await start()
      const task = await taskWithWorktree(
        client,
        JSON.stringify({ steps: [{ run: ['ted', 'run-app', 'Toucher'] }, { endTurn: true }] }),
      )
      expect(await logOf(client, task, outside)).toContain(`refused ${outside}`)
      await expect(stat(outside)).rejects.toThrow()
      const restarted = await client.ok<TaskApp>('POST', `/tasks/${task.id}/apps/start`, {
        name: 'Toucher',
      })
      expect(restarted.startedBy).toBe('human')
      await waitUntil(
        () =>
          stat(outside).then(
            () => true,
            () => undefined,
          ),
        'the App to write outside',
      )
    },
  )

  test.for([false, true])(
    'repo Bypass only removes an agent’s App sandbox with local consent: %s',
    async (consent, context) => {
      if (!consent) skipInsideTedSandbox(context)
      const outside = path.join(scratch, 'outside')
      await commitToOrigin(scratch, {
        '.ted/workflow.yaml': readsStub(`permissions: bypass\n${appsYaml(toucher(outside))}`),
      })
      const client = await start()
      const task = await taskWithWorktree(client)
      if (consent)
        await client.ok('PUT', `/factories/${task.factoryId}/permissions`, {
          mode: 'bypass',
          confirmBypass: true,
        })
      const asRun = api(
        daemon?.port ?? 0,
        (await loadRunTokens(tedPaths(home).runTokenKey)).issue(
          task.leadRunId ??
            (await client.ok<Task[]>('GET', '/tasks')).find((t) => t.id === task.id)?.leadRunId ??
            '',
        ),
      )
      expect(
        (await asRun.call('POST', `/tasks/${task.id}/apps/start`, { name: 'Toucher' })).status,
      ).toBe(200)
      const log = await logOf(client, task, outside)
      if (consent) expect(log).toContain(`wrote ${outside}`)
      else {
        expect(log).not.toContain(`wrote ${outside}`)
        await expect(readFile(outside)).rejects.toThrow()
      }
    },
  )

  test('without a working sandbox a Run’s App doesn’t start and says why, but the human’s does', async () => {
    await commitToOrigin(scratch, { '.ted/workflow.yaml': appsYaml() })
    const before = process.env.TED_SANDBOX_BIN
    process.env.TED_SANDBOX_BIN = path.join(scratch, 'no-such-sandbox')
    try {
      const client = await start()
      const task = await taskWithWorktree(
        client,
        JSON.stringify({ steps: [{ run: ['ted', 'run-app', 'API'] }, { endTurn: true }] }),
      )
      const failed = await waitForState(client, task, 'API', 'failed')
      expect(failed.problem).toContain('can’t sandbox checks and Apps')
      const started = await client.ok<TaskApp>('POST', `/tasks/${task.id}/apps/start`, {
        name: 'API',
      })
      expect(started.startedBy).toBe('human')
      await waitForState(client, task, 'API', 'running')
    } finally {
      if (before === undefined) delete process.env.TED_SANDBOX_BIN
      else process.env.TED_SANDBOX_BIN = before
    }
  })
})

test('only a Run’s start of an Electron App gets a debugging port, hidden, with --no-sandbox when sandboxed', () => {
  expect(electronEnv(4100, 'human', false)).toEqual({})
  expect(electronEnv(4100, 'automation', true, 'darwin')).toEqual({
    TED_ELECTRON_ARGS: '--remote-debugging-port=4100 --no-sandbox',
    TED_ELECTRON_HIDDEN: '1',
  })
  expect(electronEnv(4100, 'task-lead', false, 'linux').TED_ELECTRON_ARGS).toBe(
    '--remote-debugging-port=4100 --ozone-platform=headless',
  )
})

test('an App serves its own port and reaches its Task’s other Apps', () => {
  const ports = { 'web/api': 4100, 'web/site': 4101 }
  expect(servedPorts(4100, ports)).toEqual({ own: 4100, reach: [4101] })
  expect(servedPorts(undefined, ports)).toEqual({ reach: [4100, 4101] })
})

test('an Electron App gets the electron access group, once, beside the groups it lists', () => {
  expect(appAccess({ kind: 'command', electron: true })).toEqual(['electron'])
  expect(
    appAccess({ kind: 'command', electron: true, sandboxAccess: ['socket:db', 'electron'] }),
  ).toEqual(['socket:db', 'electron'])
  expect(appAccess({ kind: 'command', sandboxAccess: ['socket:db'] })).toEqual(['socket:db'])
  expect(appAccess({ kind: 'web' })).toEqual([])
})

test('a simulator or emulator App gets its device’s access group, once, and no other App does', () => {
  expect(appAccess({ kind: 'ios-simulator' })).toEqual(['ios-simulator'])
  expect(
    appAccess({ kind: 'ios-simulator', sandboxAccess: ['ios-xcode', 'ios-simulator'] }),
  ).toEqual(['ios-xcode', 'ios-simulator'])
  expect(appAccess({ kind: 'android-emulator', sandboxAccess: ['network'] })).toEqual([
    'network',
    'android-emulator',
  ])
  expect(appAccess({ kind: 'command' })).toEqual([])
  expect(appAccess({ kind: 'web', sandboxAccess: ['ios-simulator'] })).toEqual(['ios-simulator'])
})
