import { type ChildProcess, execFile } from 'node:child_process'
import { ghEnv } from '../command-env.ts'
import { redactSecrets } from '../redact.ts'

export type GhErrorKind = 'missing' | 'auth' | 'rate-limit' | 'failed'

export class GhError extends Error {
  readonly kind: GhErrorKind
  readonly status: number | undefined
  readonly output: string
  constructor(kind: GhErrorKind, message: string, status?: number, output = '') {
    super(message)
    this.kind = kind
    this.status = status
    this.output = output
  }
}

export interface GhRunOptions {
  host?: string
  cwd?: string
  input?: string
  timeoutMs?: number
}

export interface Gh {
  run(args: readonly string[], options?: GhRunOptions): Promise<string>
  api(path: string, options?: { host?: string; method?: string; body?: unknown }): Promise<unknown>
  graphql(
    query: string,
    variables?: Record<string, unknown>,
    options?: { host?: string },
  ): Promise<unknown>
}

export interface GhRunner extends Gh {
  close(): Promise<void>
}

export interface RateLimitWatch {
  limited(host: string, since: Date, retryAt: Date): void
  cleared(host: string): void
}

export interface GhOptions {
  locate(): Promise<{ bin: string; env: NodeJS.ProcessEnv }>
  onAuthError?: (host: string) => void
  rateLimit?: RateLimitWatch
  now?: () => Date
  closeGraceMs?: number
}

const defaultHost = 'github.com'
const firstBackoffMs = 60_000
const maxBackoffMs = 15 * 60_000
const maxOutput = 32 * 1024 * 1024
const closeGraceMs = 5_000

export function createGh(options: GhOptions): GhRunner {
  const now = options.now ?? (() => new Date())
  const limits = new Map<string, { since: Date; retryAt: Date; backoffMs: number }>()
  const running = new Map<Promise<string>, ChildProcess>()
  let closed = false

  async function run(args: readonly string[], runOptions: GhRunOptions = {}): Promise<string> {
    checkAllowed(args)
    const host = runOptions.host ?? defaultHost
    const usesApi = args[0] !== 'auth'
    const limit = usesApi ? limits.get(host) : undefined
    if (limit && now() < limit.retryAt) {
      throw new GhError('rate-limit', `GitHub rate limit on ${host}`)
    }
    const { bin, env } = await options.locate()
    if (closed) throw new GhError('failed', `gh ${args[0]} not run: Ted is shutting down`)
    try {
      const { done, child } = runFile(bin, args, {
        env: {
          ...ghEnv(env),
          ...(runOptions.host !== undefined && { GH_HOST: runOptions.host }),
        },
        ...(runOptions.cwd !== undefined && { cwd: runOptions.cwd }),
        ...(runOptions.input !== undefined && { input: runOptions.input }),
        timeoutMs: runOptions.timeoutMs ?? 60_000,
      })
      running.set(done, child)
      const stdout = await done.finally(() => running.delete(done))
      if (usesApi && limits.delete(host)) options.rateLimit?.cleared(host)
      return stdout
    } catch (error) {
      const failure = classify(error, args)
      if (failure.kind === 'rate-limit' && usesApi) {
        const backoffMs = limit ? Math.min(limit.backoffMs * 2, maxBackoffMs) : firstBackoffMs
        const next = {
          since: limit?.since ?? now(),
          retryAt: new Date(now().getTime() + backoffMs),
          backoffMs,
        }
        limits.set(host, next)
        options.rateLimit?.limited(host, next.since, next.retryAt)
      }
      if (failure.kind === 'auth') options.onAuthError?.(host)
      throw failure
    }
  }

  return {
    run,
    async close() {
      closed = true
      const settled = Promise.allSettled([...running.keys()])
      let timer: NodeJS.Timeout | undefined
      const graceOver = new Promise<'grace-over'>((resolve) => {
        timer = setTimeout(() => resolve('grace-over'), options.closeGraceMs ?? closeGraceMs)
      })
      const first = await Promise.race([settled, graceOver])
      clearTimeout(timer)
      if (first !== 'grace-over') return
      for (const child of running.values()) child.kill('SIGKILL')
      await settled
    },
    async api(path, { host, method = 'GET', body } = {}) {
      const args = ['api', '--method', method, path]
      const out = await run(body === undefined ? args : [...args, '--input', '-'], {
        ...(host !== undefined && { host }),
        ...(body !== undefined && { input: JSON.stringify(body) }),
      })
      return out.trim() === '' ? undefined : JSON.parse(out)
    },
    async graphql(query, variables = {}, { host } = {}) {
      const out = await run(['api', 'graphql', '--input', '-'], {
        ...(host !== undefined && { host }),
        input: JSON.stringify({ query, variables }),
      })
      return JSON.parse(out)
    },
  }
}

const authStatus = ['auth', 'status', '--json', 'hosts']

function checkAllowed(args: readonly string[]): void {
  if (args[0] !== 'auth') return
  const extra = args.slice(authStatus.length)
  const isStatus = authStatus.every((arg, i) => args[i] === arg)
  const hostOnly = extra.length === 0 || (extra.length === 2 && extra[0] === '--hostname')
  if (!isStatus || !hostOnly) {
    throw new GhError('failed', 'Ted runs only `gh auth status --json hosts` itself')
  }
}

interface RunningGh {
  done: Promise<string>
  child: ChildProcess
}

function runFile(
  bin: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; timeoutMs: number },
): RunningGh {
  let child: ChildProcess | undefined
  const done = new Promise<string>((resolve, reject) => {
    child = execFile(
      bin,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: maxOutput,
        ...(options.cwd !== undefined && { cwd: options.cwd }),
      },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr, stdout }))
        else resolve(stdout)
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(options.input)
  })
  if (!child) throw new Error('execFile returned no child process')
  return { done, child }
}

function classify(error: unknown, args: readonly string[]): GhError {
  const code = (error as { code?: unknown }).code
  if (code === 'ENOENT' || code === 'EACCES') {
    return new GhError('missing', 'GitHub CLI not found')
  }
  const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim()
  const message = redactSecrets(`gh ${args[0]} failed${stderr ? `: ${stderr}` : ''}`)
  if (/rate limit/i.test(stderr)) return new GhError('rate-limit', message)
  if (/HTTP 401|Bad credentials|gh auth login|not logged in|authentication/i.test(stderr)) {
    return new GhError('auth', message)
  }
  const status = /\(HTTP (\d{3})\)/.exec(stderr)?.[1]
  // SAFETY: runFile rejects with execFile's error, which it gives a stdout string.
  const output = String((error as { stdout?: unknown }).stdout ?? '')
  return new GhError('failed', message, status === undefined ? undefined : Number(status), output)
}
