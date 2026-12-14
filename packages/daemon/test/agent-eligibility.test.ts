import {
  type AgentKind,
  defaultMachineSettings,
  piSandboxQuestion,
  providerOffReason,
} from '@ted/protocol'
import { expect, test } from 'vitest'
import { agentWait, piModelHold } from '../src/agent-eligibility.ts'
import type { TedStore } from '../src/store/index.ts'

const scope = {
  factoryId: undefined,
  model: undefined,
  agents: { savedModel: () => undefined },
}

function store(paused?: AgentKind, problem?: string): Parameters<typeof agentWait>[0] {
  return {
    settings: () => ({ ...defaultMachineSettings, enabledAgents: ['pi', 'claude'] }),
    getRun: (id: string) =>
      id === 'live' ? ({ id } as ReturnType<TedStore['getRun']>) : undefined,
    piSandboxProblem: () => problem,
    agentPauses: () => (paused ? { [paused]: 'offline' } : {}),
  }
}

test('a new Run needs an enabled Provider and Pi needs a model', () => {
  expect(agentWait(store(), 'codex', undefined, scope)).toEqual({
    why: 'settings',
    reason: providerOffReason('codex'),
  })
  expect(agentWait(store(), 'pi', undefined, scope)).toEqual({
    why: 'settings',
    reason: piModelHold,
  })
  expect(agentWait(store(), 'pi', undefined, { ...scope, model: 'chosen' })).toBeUndefined()
})

test('Settings take priority over a Provider pause', () => {
  expect(agentWait(store('pi'), 'pi', undefined, scope)).toEqual({
    why: 'settings',
    reason: piModelHold,
  })
  expect(agentWait(store('claude'), 'claude', undefined, scope)).toEqual({
    why: 'paused',
    reason: 'offline',
  })
})

test('a live Run skips the enabled and model checks but still needs a sandbox and a ready Provider', () => {
  expect(agentWait(store(), 'codex', 'live', scope)).toBeUndefined()
  expect(agentWait(store(), 'pi', 'live', scope)).toBeUndefined()
  expect(agentWait(store('pi'), 'pi', 'live', scope)).toEqual({ why: 'paused', reason: 'offline' })
  expect(agentWait(store(undefined, 'unavailable'), 'pi', 'live', scope)).toEqual({
    why: 'settings',
    reason: piSandboxQuestion('unavailable'),
  })
})

test('a continuation checks the incoming Provider’s Settings and the current Provider’s pause', () => {
  const switching = { ...scope, pauseAgent: 'claude' as const }
  expect(agentWait(store('claude'), 'pi', undefined, switching)).toEqual({
    why: 'settings',
    reason: piModelHold,
  })
  expect(agentWait(store('claude'), 'pi', undefined, { ...switching, model: 'chosen' })).toEqual({
    why: 'paused',
    reason: 'offline',
  })
})
