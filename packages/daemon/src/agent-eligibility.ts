import { type AgentKind, piSandboxQuestion, providerOffReason } from '@ted/protocol'
import type { Agents } from './agents/index.ts'
import { RequestError } from './errors.ts'
import { factoryPermissions } from './permissions.ts'
import type { TedStore } from './store/index.ts'

export class AgentDisabledError extends RequestError {
  constructor(agent: AgentKind) {
    super(409, `${agent} is off. Enable it in Settings → Providers to start new Runs.`)
  }
}

export const piModelHold = 'Choose a model for Pi in Settings before Pi work starts.'

export interface StartScope {
  factoryId: string | undefined
  model: string | undefined
  agents: Pick<Agents, 'savedModel'>
  alwaysAuto?: boolean
}

type StartStore = Pick<TedStore, 'settings' | 'piSandboxProblem' | 'getRun'>

export function piSandboxHold(
  store: Pick<StartStore, 'settings' | 'piSandboxProblem'>,
): string | undefined {
  const problem = store.piSandboxProblem()
  return problem === undefined || store.settings().piUnsandboxedAllowed
    ? undefined
    : piSandboxQuestion(problem)
}

export function agentStartHold(
  store: StartStore,
  agent: AgentKind,
  runId: string | undefined,
  scope: StartScope,
): string | undefined {
  const live = runId !== undefined && store.getRun(runId) !== undefined
  if (!store.settings().enabledAgents.includes(agent) && !live) return providerOffReason(agent)
  if (agent !== 'pi') return undefined
  const bypass =
    scope.alwaysAuto !== true &&
    scope.factoryId !== undefined &&
    factoryPermissions(store, scope.factoryId) === 'bypass'
  const held = bypass ? undefined : piSandboxHold(store)
  if (held !== undefined) return held
  if (!live && scope.model === undefined && scope.agents.savedModel('pi') === undefined)
    return piModelHold
  return undefined
}

export type AgentWait = { why: 'settings' | 'paused'; reason: string }

export function agentWait(
  store: StartStore & Pick<TedStore, 'agentPauses'>,
  agent: AgentKind,
  runId: string | undefined,
  scope: StartScope & { pauseAgent?: AgentKind },
): AgentWait | undefined {
  const held = agentStartHold(store, agent, runId, scope)
  if (held !== undefined) return { why: 'settings', reason: held }
  const paused = store.agentPauses()[scope.pauseAgent ?? agent]
  return paused === undefined ? undefined : { why: 'paused', reason: paused }
}
