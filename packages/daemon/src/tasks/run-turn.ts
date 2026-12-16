import { type AgentKind, agentDisplayNames, type ConversationEntry } from '@ted/protocol'
import type { Agent } from '../agents/index.ts'
import { redactSecrets } from '../redact.ts'

export interface AgentTrouble {
  agent: AgentKind
  cause: 'sign-in' | 'usage-limit' | 'provider' | 'paused'
  reason: string
  resetsAt?: string
}

export function runTurn(agent: Agent, entries: readonly ConversationEntry[], cwd: string) {
  function endedSince(since: number): boolean {
    let started = false
    return entries.some((e) => {
      if (e.offset < since) return false
      const state = agent.stateFrom(e.line)
      if (state === 'working' || state === 'waiting' || agent.acceptedTextFrom(e.line)) {
        started = true
      }
      return started && state === 'idle'
    })
  }

  function finalMessage(): string | undefined {
    const chat = agent.chat(entries, cwd)
    const turnStart = chat.findLastIndex((e) => e.kind === 'user')
    const text = chat.slice(turnStart + 1).findLast((e) => e.kind === 'agent')?.text
    return text?.trim() ? text : undefined
  }

  function turnError(): string | undefined {
    let error: string | undefined
    for (const e of entries) {
      const failed = agent.turnErrorFrom(e.line)
      if (failed !== undefined) error = failed
      else if (agent.acceptedTextFrom(e.line) !== undefined || agent.agentTextFrom(e.line)) {
        error = undefined
      }
    }
    return error === undefined ? undefined : redactSecrets(error)
  }

  function reported(): boolean {
    return finalMessage() !== undefined && !turnError()
  }

  function latestTurn(): string[] {
    const lines = entries.map((e) => e.line)
    const start = lines.findLastIndex((line) => agent.acceptedTextFrom(line) !== undefined)
    return lines.slice(start + 1)
  }

  function trouble(): AgentTrouble | undefined {
    const name = agentDisplayNames[agent.kind]
    const lines = latestTurn()
    if (lines.some((line) => agent.authErrorFrom(line)))
      return {
        agent: agent.kind,
        cause: 'sign-in',
        reason: `${name} isn’t signed in. Sign in to ${name} again under Settings → Providers`,
      }
    const usage = lines.map((line) => agent.usageFrom(line)).findLast((u) => u?.limited === true)
    if (usage)
      return {
        agent: agent.kind,
        cause: 'usage-limit',
        reason: `${name} reached its usage limit`,
        ...(usage.resetsAt !== undefined && { resetsAt: usage.resetsAt }),
      }
    const error = turnError()
    return error === undefined ? undefined : { agent: agent.kind, cause: 'provider', reason: error }
  }

  return { endedSince, finalMessage, reported, trouble }
}
