import {
  type AgentHealth,
  type AgentHealthState,
  type AgentKind,
  agentDisplayNames,
  agentKinds,
  agentProblem,
  agentShortNames,
  antigravityPlanNotice,
  type Billing,
  bannerId,
  type DaemonEvent,
  type FixCommand,
  isBilledAgent,
  type MachineSettings,
  offlineProblem,
  type PlanUsage,
  type PlanWindow,
  pausedReason,
  piSandboxProblem,
  resetTime,
  runsPaused,
  usageLimitProblem,
} from '@ted/protocol'
import { piSandboxHold } from '../agent-eligibility.ts'
import type { CredentialReport } from '../agents/agent.ts'
import type { Agents } from '../agents/index.ts'
import { compareVersions } from '../backups.ts'
import type { Banners } from '../banners.ts'
import { findBinSync } from '../cli-env.ts'
import type { Environment } from '../command-env.ts'
import { RequestError } from '../errors.ts'
import type { Sandbox } from '../sandbox.ts'
import type { TedStore } from '../store/index.ts'
import type { OpenTerminal } from '../terminal.ts'
import { runCli, versionIn } from './cli.ts'

export const healthIntervalMs = 10 * 60 * 1000
export const fixPollMs = 5_000
export const fixWatchMs = 10 * 60 * 1000
export const freshForMs = 30_000
export const limitProbeMs = 15 * 60 * 1000
const resetMarginMs = 5_000
const usageAgeEveryMs = 60_000

export interface AgentHealthMonitor {
  list(): AgentHealth[]
  check(kinds?: readonly AgentKind[], options?: { reloadEnv?: boolean }): Promise<AgentHealth[]>
  ready(kind: AgentKind): Promise<boolean>
  authFailed(kind: AgentKind, provider?: string): void
  limited(kind: AgentKind, resetsAt?: string): void
  usable(kind: AgentKind): void
  testEnded(kind: AgentKind, runId: string): void
  credentialReported(kind: AgentKind, report: CredentialReport): boolean
  planUsage(kind: AgentKind, windows: readonly PlanWindow[]): void
  setOnline(online: boolean): void
  fix(kind: AgentKind): Promise<AgentHealth>
  models(kind: AgentKind): Promise<string[]>
  onReady(listener: (kind: AgentKind) => void): void
  onPaused(listener: (kind: AgentKind, state: AgentHealthState) => void): void
  onProbe(listener: (kind: AgentKind) => string | undefined): void
  onVersion(listener: (kind: AgentKind, version: string) => void): void
  close(): void
}

export interface AgentHealthOptions {
  agents: Agents
  environment: Environment
  store: TedStore
  banners: Banners
  home: string
  runEnv: () => NodeJS.ProcessEnv
  openTerminal: OpenTerminal
  emit?: (event: DaemonEvent) => void
  intervalMs?: number
  fixPollMs?: number
  probeAfterMs?: number
  sandbox?: Pick<Sandbox, 'problem'>
}

interface RunSignOut {
  stamp: string | undefined
  tryNext: boolean
  provider?: string
  testRunId?: string
}

interface Limit {
  resetsAt?: string
  timer: NodeJS.Timeout
}

export function createAgentHealth(options: AgentHealthOptions): AgentHealthMonitor {
  const { agents, environment, store, banners, home } = options
  const probeAfterMs = options.probeAfterMs ?? limitProbeMs
  const inspected = new Map<AgentKind, AgentHealth>()
  const latest = new Map<AgentKind, AgentHealth>()
  interface Check {
    promise: Promise<AgentHealth>
    applied: boolean
    stamp?: string | undefined
  }
  const checking = new Map<AgentKind, Check>()
  const readyListeners = new Set<(kind: AgentKind) => void>()
  const pausedListeners = new Set<(kind: AgentKind, state: AgentHealthState) => void>()
  const probeListeners = new Set<(kind: AgentKind) => string | undefined>()
  const versionListeners = new Set<(kind: AgentKind, version: string) => void>()
  const watches = new Map<AgentKind, NodeJS.Timeout>()
  const limits = new Map<AgentKind, Limit>()
  const wrongKeys = new Map<AgentKind, string | undefined>()
  const runSignOuts = new Map<AgentKind, RunSignOut>()
  const usage = new Map<AgentKind, PlanUsage>()
  const usageTimers = new Map<AgentKind, NodeJS.Timeout>()
  const usageReads = new Set<AbortController>()
  const readingUsage = new Set<AgentKind>()
  let offline = false
  let closed = false

  const emit = (event: DaemonEvent) => options.emit?.(event)
  const enabled = (kind: AgentKind) => store.settings().enabledAgents.includes(kind)
  const retained = (kind: AgentKind) =>
    store.listRuns().some((run) => run.agent === kind && run.state !== 'finished')
  const placeholder = (kind: AgentKind): AgentHealth => ({
    agent: kind,
    minimumVersion: agents.get(kind).health.minimumVersion,
    state: 'ready',
    checkedAt: new Date(0).toISOString(),
    pausedRuns: 0,
  })
  for (const kind of agentKinds) if (!enabled(kind)) inspected.set(kind, placeholder(kind))
  const announced = new Map<AgentKind, { shown: string; usageAt: number }>()
  const shownAs = (health: AgentHealth) =>
    JSON.stringify({ ...health, planUsage: health.planUsage && { ...health.planUsage, at: '' } })
  const announce = (health: AgentHealth) => {
    announced.set(health.agent, {
      shown: shownAs(health),
      usageAt: health.planUsage ? Date.parse(health.planUsage.at) : 0,
    })
    emit({ type: 'agent-health-changed', health })
  }
  const billing = (kind: AgentKind): Billing =>
    isBilledAgent(kind) ? store.settings().billing[kind] : 'subscription'
  const pausesFor = (kind: AgentKind) => agents.get(kind).health.ignoresOfflineAndLimits !== true
  for (const kind of agentKinds) {
    const reason = store.agentPauses()[kind]
    const signedOut = [
      pausedReason(kind, 'signed-out', undefined, store.settings()),
      `${agentDisplayNames[kind]} is signed out`,
    ]
    if (reason === undefined) continue
    const agent = agents.get(kind)
    const named = agent.health.runSignOutFrom?.(reason)
    if (!signedOut.includes(reason) && named === undefined) continue
    const changedAt = agent.health.signInChangedAt?.(
      agent.environment(options.runEnv(), billing(kind)),
    )
    const since = Date.parse(store.agentPausedSince(kind) ?? '')
    runSignOuts.set(kind, {
      stamp: signInStamp(kind),
      tryNext: changedAt !== undefined && !(changedAt <= since),
      ...(named?.provider !== undefined && { provider: named.provider }),
    })
  }

  function fixFor(kind: AgentKind, state: AgentHealthState): FixCommand | undefined {
    const spec = agents.get(kind).health
    if (state === 'not-installed') return { label: 'Install', command: spec.install }
    if (state === 'signed-out' || state === 'wrong-credential') {
      return { label: 'Sign in', command: spec.signIn(options.runEnv()) }
    }
    if (state === 'too-old') return { label: 'Update', command: spec.update }
    return undefined
  }

  async function inspect(kind: AgentKind): Promise<AgentHealth> {
    const agent = agents.get(kind)
    const spec = agent.health
    const env = agent.environment(options.runEnv(), billing(kind))
    const base = { agent: kind, minimumVersion: spec.minimumVersion, pausedRuns: 0 }
    const done = (state: AgentHealthState, extra: Partial<AgentHealth> = {}): AgentHealth => ({
      ...base,
      ...extra,
      state,
      checkedAt: new Date().toISOString(),
    })
    const binary = findBinSync(agent.binary, env)
    if (!binary) return done('not-installed')
    const cli = (args: string[]) => runCli(binary, args, { env, cwd: home })
    const versionRun = await cli(spec.versionArgs)
    const version = versionIn(versionRun.stdout) ?? versionIn(versionRun.stderr)
    const found = { path: binary, ...(version !== undefined && { version }) }
    if (version !== undefined && compareVersions(version, spec.minimumVersion) < 0)
      return done('too-old', found)
    const auth = spec.inspect
      ? await spec.inspect({
          binary,
          env,
          cwd: home,
          billing: billing(kind),
          planAccepted: store.settings().antigravityPlanAccepted,
        })
      : spec.auth(await cli(spec.authArgs))
    if (auth.problem) return done('unavailable', { ...found, ...auth.problem })
    if (!auth.signedIn) return done('signed-out', found)
    const account = { ...found, ...(auth.account !== undefined && { account: auth.account }) }
    if (auth.billing === 'api-key' && billing(kind) === 'subscription') {
      return done('wrong-credential', account)
    }
    return done('ready', account)
  }

  const listing = new Map<AgentKind, Promise<string[]>>()

  function models(kind: AgentKind): Promise<string[]> {
    const running = listing.get(kind)
    if (running) return running
    const agent = agents.get(kind)
    const list = agent.health.models
    if (!list || !enabled(kind) || inspected.get(kind)?.state === 'too-old')
      return Promise.resolve([])
    const env = agent.environment(options.runEnv(), billing(kind))
    const binary = findBinSync(agent.binary, env)
    if (!binary) return Promise.resolve([])
    const asked = list({ binary, env, cwd: home })
      .then((found) => found ?? [])
      .catch(() => [])
      .finally(() => listing.delete(kind))
    listing.set(kind, asked)
    return asked
  }

  function compose(kind: AgentKind): AgentHealth | undefined {
    const found = inspected.get(kind)
    if (!found) return undefined
    const limit = pausesFor(kind) ? limits.get(kind) : undefined
    const wrongKey = wrongKeys.has(kind)
    const state: AgentHealthState =
      found.state !== 'ready'
        ? found.state
        : runSignOuts.has(kind)
          ? 'signed-out'
          : wrongKey
            ? 'wrong-credential'
            : offline && pausesFor(kind)
              ? 'offline'
              : limit
                ? 'usage-limit'
                : 'ready'
    const signOut = found.state === 'ready' ? runSignOuts.get(kind) : undefined
    const runReason = agents.get(kind).health.runSignOutReason
    const reason =
      state === 'unavailable'
        ? found.reason
        : signOut && runReason
          ? runReason(signOut.provider)
          : pausedReason(kind, state, limit?.resetsAt, store.settings())
    const fix = state === 'unavailable' ? found.fix : fixFor(kind, state)
    const keySource = wrongKeys.get(kind)
    const plan = usage.get(kind)
    const { reason: _, fix: __, limitResetsAt: ___, keySource: ____, ...rest } = found
    return {
      ...rest,
      state,
      ...(reason !== undefined && { reason }),
      ...(fix && { fix }),
      ...(state === 'usage-limit' &&
        limit?.resetsAt !== undefined && {
          limitResetsAt: limit.resetsAt,
        }),
      ...(state === 'wrong-credential' && {
        keySource: agents.get(kind).keyHelp(keySource),
      }),
      ...(plan && { planUsage: plan }),
      pausedRuns: store.pausedRunCount(kind),
    }
  }

  function showBanners(health: AgentHealth): void {
    const ref = { problem: agentProblem, subject: health.agent }
    const limitRef = { problem: usageLimitProblem, subject: health.agent }
    if (!enabled(health.agent) && !retained(health.agent)) {
      banners.clear(ref)
      banners.clear(limitRef)
      return
    }
    const count = health.pausedRuns > 0 ? ` · ${runsPaused(health.pausedRuns)}` : ''
    if (health.state === 'usage-limit') {
      const resets =
        health.limitResetsAt !== undefined
          ? ` · resets ${resetTime(health.limitResetsAt, undefined, store.settings())}`
          : ''
      banners.raise({
        ...limitRef,
        severity: 'stops-work',
        text: `${agentShortNames[health.agent]} usage limit${resets}${count}`,
        action: { label: 'Open', opens: { kind: 'settings', section: 'agents' } },
      })
    } else banners.clear(limitRef)
    const agentState = !['ready', 'usage-limit', 'offline'].includes(health.state)
    const needed = health.state !== 'not-installed' || health.pausedRuns > 0
    if (!agentState || !needed || health.reason === undefined) {
      banners.clear(ref)
      return
    }
    banners.raise({
      ...ref,
      severity: 'stops-work',
      text: `${health.reason}${count}`,
      action:
        health.state === 'wrong-credential' || !health.fix
          ? { label: 'Fix', opens: { kind: 'settings', section: 'agents' } }
          : { label: 'Fix', section: 'agents' },
    })
  }

  function showOffline(): void {
    const ref = { problem: offlineProblem }
    if (!offline) {
      banners.clear(ref)
      return
    }
    const paused = agentKinds.reduce((sum, kind) => sum + store.pausedRunCount(kind), 0)
    banners.raise({
      ...ref,
      severity: 'stops-work',
      text:
        paused > 0
          ? `You’re offline · ${runsPaused(paused)} until the connection returns`
          : 'You’re offline · Runs wait until the connection returns',
    })
  }

  function publish(kind: AgentKind): AgentHealth | undefined {
    const before = latest.get(kind)
    const health = compose(kind)
    if (!health) return undefined
    store.pauseAgent(kind, !enabled(kind) && !retained(kind) ? undefined : health.reason)
    const counted = { ...health, pausedRuns: store.pausedRunCount(kind) }
    latest.set(kind, counted)
    showBanners(counted)
    showOffline()
    announce(counted)
    if (counted.state === 'ready') {
      const held = store.heldRuns().some((h) => h.agent === kind)
      if (before?.state !== 'ready' || held) {
        for (const listener of readyListeners) listener(kind)
      }
    } else if (before?.state !== counted.state) {
      for (const listener of pausedListeners) listener(kind, counted.state)
    }
    return counted
  }

  function signInStamp(kind: AgentKind): string | undefined {
    const agent = agents.get(kind)
    return agent.health.signInStamp?.(agent.environment(options.runEnv(), billing(kind)))
  }

  function trySignIn(kind: AgentKind): void {
    const signOut = runSignOuts.get(kind)
    if (!signOut) return
    const stamp = signInStamp(kind)
    const testRunId = probeRun(kind)
    if (testRunId === undefined) runSignOuts.delete(kind)
    else runSignOuts.set(kind, { ...signOut, stamp, tryNext: false, testRunId })
  }

  function probeRun(kind: AgentKind): string | undefined {
    for (const listener of probeListeners) {
      const runId = listener(kind)
      if (runId !== undefined) return runId
    }
    return undefined
  }

  function apply(health: AgentHealth): AgentHealth {
    inspected.set(health.agent, health)
    const signOut = runSignOuts.get(health.agent)
    if (
      signOut &&
      health.state === 'ready' &&
      (signOut.tryNext ||
        (agents.get(health.agent).health.signInStamp !== undefined &&
          signInStamp(health.agent) !== signOut.stamp))
    )
      trySignIn(health.agent)
    const { version } = health
    if (version !== undefined)
      for (const listener of versionListeners) listener(health.agent, version)
    if (health.state === 'ready') stopWatching(health.agent)
    return publish(health.agent) ?? health
  }

  function scheduleUsage(kind: AgentKind): void {
    clearTimeout(usageTimers.get(kind))
    usageTimers.delete(kind)
    if (closed || !enabled(kind) || !agents.get(kind).readPlanUsage) return
    const resets = (usage.get(kind)?.windows ?? [])
      .flatMap((window) => (window.resetsAt ? [Date.parse(window.resetsAt)] : []))
      .filter((at) => at + resetMarginMs > Date.now())
    if (!resets.length) return
    const delay = Math.min(Math.min(...resets) + resetMarginMs - Date.now(), 2_147_483_647)
    const timer = setTimeout(
      () => {
        usageTimers.delete(kind)
        const active = checking.get(kind)?.promise
        void (async () => {
          if (active) await active.catch(() => undefined)
          if (!closed) await checkOne(kind)
        })().catch((error: unknown) => console.error('agent health check failed:', error))
      },
      Math.max(1, delay),
    )
    timer.unref()
    usageTimers.set(kind, timer)
  }

  async function refreshUsage(kind: AgentKind, health: AgentHealth): Promise<void> {
    const agent = agents.get(kind)
    if (
      closed ||
      !enabled(kind) ||
      offline ||
      health.state !== 'ready' ||
      wrongKeys.has(kind) ||
      billing(kind) !== 'subscription' ||
      !agent.readPlanUsage ||
      !health.path ||
      readingUsage.has(kind)
    )
      return
    const before = usage.get(kind)
    const controller = new AbortController()
    usageReads.add(controller)
    readingUsage.add(kind)
    try {
      const windows = await agent.readPlanUsage({
        binary: health.path,
        env: agent.environment(options.runEnv(), billing(kind)),
        cwd: home,
        signal: controller.signal,
      })
      if (
        closed ||
        offline ||
        billing(kind) !== 'subscription' ||
        wrongKeys.has(kind) ||
        usage.get(kind) !== before ||
        windows === undefined
      )
        return
      usage.set(kind, { windows, at: new Date().toISOString(), from: 'read' })
      publish(kind)
    } catch {
      // Usage is best-effort; a failed read must not pause work or refresh its timestamp.
    } finally {
      usageReads.delete(controller)
      readingUsage.delete(kind)
      scheduleUsage(kind)
    }
  }

  async function withSandboxProblem(health: AgentHealth): Promise<AgentHealth> {
    if (health.agent !== 'pi' || !options.sandbox) return health
    const sandboxProblem = await options.sandbox.problem()
    store.setPiSandboxProblem(sandboxProblem)
    return { ...health, ...(sandboxProblem !== undefined && { sandboxProblem }) }
  }

  let piHeld = piSandboxHold(store) !== undefined
  function showPiSandbox(): void {
    const ref = { problem: piSandboxProblem }
    const held = piSandboxHold(store)
    const wasHeld = piHeld
    piHeld = held !== undefined
    if (held === undefined || !enabled('pi')) banners.clear(ref)
    else
      banners.raise({
        ...ref,
        severity: 'stops-work',
        text: held,
        action: { label: 'Open Settings', opens: { kind: 'settings', section: 'agents' } },
      })
    if (wasHeld && !piHeld && latest.get('pi')?.state === 'ready')
      for (const listener of readyListeners) listener('pi')
  }

  function checkOne(kind: AgentKind): Promise<AgentHealth> {
    const running = checking.get(kind)
    if (running && (!running.applied || running.stamp === signInStamp(kind))) return running.promise
    const check: Omit<Check, 'promise'> = { applied: false }
    const promise = inspect(kind)
      .then(withSandboxProblem)
      .then(async (health) => {
        if (closed) return health
        check.stamp = signInStamp(kind)
        apply(health)
        check.applied = true
        if (kind === 'pi') showPiSandbox()
        await refreshUsage(kind, health)
        return latest.get(kind) ?? health
      })
      .finally(() => {
        if (checking.get(kind) === check) checking.delete(kind)
      })
    checking.set(kind, Object.assign(check, { promise }))
    return promise
  }

  async function check(
    kinds: readonly AgentKind[] = agentKinds,
    { reloadEnv = false }: { reloadEnv?: boolean } = {},
  ): Promise<AgentHealth[]> {
    if (reloadEnv) {
      await environment.reload()
      for (const kind of kinds) {
        if (!enabled(kind) && !retained(kind)) continue
        wrongKeys.delete(kind)
        const signOut = runSignOuts.get(kind)
        if (signOut && agents.get(kind).health.signInStamp === undefined)
          runSignOuts.set(kind, { ...signOut, tryNext: true })
      }
    }
    return Promise.all(
      kinds.map((kind) =>
        enabled(kind) || (retained(kind) && store.agentPauses()[kind] !== undefined)
          ? checkOne(kind)
          : Promise.resolve(latest.get(kind) ?? placeholder(kind)),
      ),
    )
  }

  function stopWatching(kind: AgentKind): void {
    const timer = watches.get(kind)
    if (timer) clearInterval(timer)
    watches.delete(kind)
  }

  function watch(kind: AgentKind): void {
    stopWatching(kind)
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (Date.now() - startedAt > fixWatchMs) return stopWatching(kind)
      const reload =
        inspected.get(kind)?.state === 'not-installed' ? environment.reload() : undefined
      Promise.resolve(reload)
        .then(() => checkOne(kind))
        .catch((error: unknown) => console.error('agent health check failed:', error))
    }, options.fixPollMs ?? fixPollMs)
    timer.unref()
    watches.set(kind, timer)
  }

  function clearLimit(kind: AgentKind): void {
    const limit = limits.get(kind)
    if (!limit) return
    clearTimeout(limit.timer)
    limits.delete(kind)
    publish(kind)
  }

  function probe(kind: AgentKind): void {
    const limit = limits.get(kind)
    if (!limit || closed) return
    if (compose(kind)?.state !== 'usage-limit') {
      limit.timer = setTimeout(() => probe(kind), probeAfterMs)
      limit.timer.unref()
      return
    }
    if (probeRun(kind) === undefined) {
      clearLimit(kind)
      return
    }
    limit.timer = setTimeout(() => probe(kind), probeAfterMs)
    limit.timer.unref()
  }

  function limited(kind: AgentKind, reported?: string): void {
    if (closed || !pausesFor(kind)) return
    const current = limits.get(kind)
    const known = current?.resetsAt
    const resetsAt =
      reported ?? (known !== undefined && Date.parse(known) > Date.now() ? known : undefined)
    if (current) clearTimeout(current.timer)
    const resetsIn = resetsAt === undefined ? undefined : Date.parse(resetsAt) - Date.now()
    const timer =
      resetsIn === undefined
        ? setTimeout(() => probe(kind), probeAfterMs)
        : setTimeout(() => clearLimit(kind), Math.max(0, resetsIn) + resetMarginMs)
    timer.unref()
    limits.set(kind, { ...(resetsAt !== undefined && { resetsAt }), timer })
    const before = latest.get(kind)
    if (before?.state === 'usage-limit' && before.limitResetsAt === resetsAt) return
    if (inspected.has(kind)) publish(kind)
    else void checkOne(kind).catch((error: unknown) => console.error(error))
  }

  const interval = setInterval(() => {
    check().catch((error: unknown) => console.error('agent health check failed:', error))
  }, options.intervalMs ?? healthIntervalMs)
  interval.unref()

  let displayedAs = JSON.stringify([store.settings().timeFormat, store.settings().timeZone])
  const billed = (settings: MachineSettings) =>
    JSON.stringify([settings.billing, settings.antigravityPlanAccepted])
  let billedAs = billed(store.settings())
  // Before the first check finishes, queued work asks the store whether a kind is paused.
  if (
    (enabled('antigravity') || retained('antigravity')) &&
    billing('antigravity') === 'subscription' &&
    !store.settings().antigravityPlanAccepted
  )
    store.pauseAgent('antigravity', antigravityPlanNotice)
  let enabledBefore = [...store.settings().enabledAgents]
  const unsubscribe = store.subscribe((event) => {
    if (event.type === 'settings-changed') {
      showPiSandbox()
      const newlyEnabled = event.settings.enabledAgents.filter(
        (kind) => !enabledBefore.includes(kind),
      )
      enabledBefore = [...event.settings.enabledAgents]
      for (const kind of agentKinds) {
        if (!enabled(kind)) {
          if (!retained(kind)) stopWatching(kind)
          clearTimeout(usageTimers.get(kind))
          usageTimers.delete(kind)
          publish(kind)
        }
      }
      if (newlyEnabled.length)
        void check(newlyEnabled).catch((error: unknown) => console.error(error))
      const display = JSON.stringify([event.settings.timeFormat, event.settings.timeZone])
      if (display !== displayedAs) {
        displayedAs = display
        for (const kind of agentKinds) publish(kind)
      }
      const now = billed(event.settings)
      if (now === billedAs) return
      billedAs = now
      for (const kind of agentKinds) {
        if (billing(kind) === 'api-key' && wrongKeys.has(kind)) wrongKeys.delete(kind)
      }
      void check().catch((error: unknown) => console.error('agent health check failed:', error))
      return
    }
    if (event.type === 'run-updated' && event.run.state === 'finished' && !enabled(event.run.agent))
      publish(event.run.agent)
    if (event.type !== 'task-updated') return
    for (const health of latest.values()) {
      if (health.state === 'ready') continue
      const pausedRuns = store.pausedRunCount(health.agent)
      if (pausedRuns === health.pausedRuns) continue
      const counted = { ...health, pausedRuns }
      latest.set(health.agent, counted)
      showBanners(counted)
      showOffline()
      announce(counted)
    }
  })

  banners.onAction(agentProblem, async (banner) => {
    const subject = agentKinds.find(
      (k) => banner.id === bannerId({ problem: agentProblem, subject: k }),
    )
    if (subject) await fix(subject)
  })

  async function fix(kind: AgentKind): Promise<AgentHealth> {
    const health = latest.get(kind) ?? (await checkOne(kind))
    if (!health.fix) throw new RequestError(409, `${health.reason ?? 'This Provider'} needs no fix`)
    await options
      .openTerminal(health.fix.command, environment.current())
      .catch((error: unknown) => {
        throw new RequestError(409, error instanceof Error ? error.message : String(error))
      })
    watch(kind)
    return health
  }

  return {
    list: () =>
      agentKinds.flatMap((kind) => latest.get(kind) ?? (!enabled(kind) ? [placeholder(kind)] : [])),
    check,
    async ready(kind) {
      if (!enabled(kind) && !retained(kind)) return false
      const known = latest.get(kind)
      const fresh =
        known?.state === 'ready' && Date.now() - Date.parse(known.checkedAt) < freshForMs
      return fresh || (await checkOne(kind)).state === 'ready'
    },
    authFailed(kind, provider) {
      runSignOuts.set(kind, {
        stamp: signInStamp(kind),
        tryNext: false,
        ...(provider !== undefined && { provider }),
      })
      if (inspected.has(kind)) publish(kind)
      checkOne(kind).catch((error: unknown) => console.error('agent health check failed:', error))
    },
    limited,
    testEnded(kind, runId) {
      if (runSignOuts.get(kind)?.testRunId !== runId) return
      trySignIn(kind)
      if (!runSignOuts.has(kind) && inspected.has(kind)) publish(kind)
    },
    usable(kind) {
      const signedIn = runSignOuts.delete(kind)
      clearLimit(kind)
      if (signedIn && inspected.has(kind)) publish(kind)
    },
    credentialReported(kind, report) {
      if (report.billing !== 'api-key' || billing(kind) !== 'subscription') return false
      if (wrongKeys.has(kind) && wrongKeys.get(kind) === report.source) return true
      wrongKeys.set(kind, report.source)
      if (inspected.has(kind)) publish(kind)
      else void checkOne(kind).catch((error: unknown) => console.error(error))
      return true
    },
    planUsage(kind, windows) {
      const before = usage.get(kind)
      const merged = new Map((before?.windows ?? []).map((w) => [w.window, w]))
      for (const window of windows) merged.set(window.window, window)
      usage.set(kind, {
        windows: [...merged.values()].sort((a, b) => a.window.localeCompare(b.window)),
        at: new Date().toISOString(),
        from: kind === 'codex' ? 'read' : 'run',
      })
      scheduleUsage(kind)
      const known = latest.get(kind)
      if (!known) return
      const updated = { ...known, planUsage: usage.get(kind) as PlanUsage }
      latest.set(kind, updated)
      const last = announced.get(kind)
      const aged = Date.parse(updated.planUsage.at) - (last?.usageAt ?? 0) >= usageAgeEveryMs
      if (last?.shown === shownAs(updated) && !aged) return
      announce(updated)
    },
    setOnline(online) {
      if (offline === !online || closed) return
      offline = !online
      showOffline()
      for (const kind of agentKinds) publish(kind)
    },
    fix,
    models,
    onReady(listener) {
      readyListeners.add(listener)
    },
    onPaused(listener) {
      pausedListeners.add(listener)
    },
    onProbe(listener) {
      probeListeners.add(listener)
    },
    onVersion(listener) {
      versionListeners.add(listener)
    },
    close() {
      closed = true
      clearInterval(interval)
      for (const controller of usageReads) controller.abort()
      for (const timer of usageTimers.values()) clearTimeout(timer)
      usageTimers.clear()
      for (const kind of [...watches.keys()]) stopWatching(kind)
      for (const limit of limits.values()) clearTimeout(limit.timer)
      limits.clear()
      unsubscribe()
    },
  }
}
