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

  function latest() {
    const start = entries.findLastIndex((e) => agent.turnFrom(e.line) === 'started')
    const turn = entries.slice(Math.max(start, 0))
    const output = afterRequest(turn)
    const interruption = interruptions(output)
    const fresh = interruption ? output.slice(interruption.index + 1) : output
    const interrupted =
      interruption !== undefined && !fresh.some((e) => agent.agentTextFrom(e.line)?.trim())
    return {
      started: start >= 0,
      completed: output.some((e) => agent.turnFrom(e.line) === 'completed'),
      interrupted,
      reply: interrupted || turnError(fresh) ? undefined : lastReply(fresh),
      reason: interrupted ? interruption.problem.reason : undefined,
    }
  }

  function lastReply(output: readonly ConversationEntry[]) {
    const chat = agent.chat(output, cwd)
    const turnStart = chat.findLastIndex((e) => e.kind === 'user')
    const reply = chat.slice(turnStart + 1).findLast((e) => e.kind === 'agent')
    return reply?.text.trim() ? reply : undefined
  }

  function finalMessage(): string | undefined {
    return lastReply(entries)?.text
  }

  function turnError(output: readonly ConversationEntry[]): string | undefined {
    let error: string | undefined
    for (const e of output) {
      const failed = agent.turnErrorFrom(e.line)
      if (failed !== undefined) error = failed
      else if (agent.acceptedTextFrom(e.line) !== undefined || agent.agentTextFrom(e.line)) {
        error = undefined
      }
    }
    return error === undefined ? undefined : redactSecrets(error)
  }

  function reported(): boolean {
    return finalMessage() !== undefined && !turnError(entries)
  }

  function afterRequest(output: readonly ConversationEntry[]) {
    const start = output.findLastIndex((e) => agent.acceptedTextFrom(e.line) !== undefined)
    return output.slice(start + 1)
  }

  function interruptions(output: readonly ConversationEntry[]) {
    const name = agentDisplayNames[agent.kind]
    let index = -1
    let problem: AgentTrouble | undefined
    for (const [position, entry] of output.entries()) {
      if (agent.authErrorFrom(entry.line)) {
        index = position
        problem = {
          agent: agent.kind,
          cause: 'sign-in',
          reason: `${name} isn’t signed in. Sign in to ${name} again under Settings → Providers`,
        }
        continue
      }
      const usage = agent.usageFrom(entry.line)
      if (!usage?.limited) continue
      index = position
      if (problem?.cause === 'sign-in') continue
      problem = {
        agent: agent.kind,
        cause: 'usage-limit',
        reason: `${name} reached its usage limit`,
        ...(usage.resetsAt !== undefined && { resetsAt: usage.resetsAt }),
      }
    }
    return problem && { index, problem }
  }

  function trouble(): AgentTrouble | undefined {
    const interruption = interruptions(afterRequest(entries))
    if (interruption) return interruption.problem
    const error = turnError(entries)
    return error === undefined ? undefined : { agent: agent.kind, cause: 'provider', reason: error }
  }

  return { latest, endedSince, finalMessage, reported, trouble }
}
