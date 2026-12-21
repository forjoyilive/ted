import { expect, test } from 'vitest'
import { claudeAgent } from '../src/agents/claude.ts'
import { codexAgent } from '../src/agents/codex.ts'
import { runTurn } from '../src/runs/run-turn.ts'

const agent = claudeAgent('claude')
const user = JSON.stringify({ type: 'user', message: { content: 'Review this' } })
const answer = (text: string) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const idle = JSON.stringify({ type: 'result' })
const turn = (...lines: string[]) =>
  runTurn(
    agent,
    lines.map((line, offset) => ({ line, offset })),
    '/repo',
  )

test('only the last agent message after the latest request counts', () => {
  const latest = turn(user, answer('old'), idle, user, answer('draft'), answer('Done'), idle)
  expect(latest.finalMessage()).toBe('Done')
  expect(latest.reported()).toBe(true)
  expect(latest.endedSince(3)).toBe(true)
  expect(turn(user, answer('old'), idle, user).endedSince(3)).toBe(false)
})

test('a whitespace-only reply cannot reuse the previous answer', () => {
  const latest = turn(user, answer('old'), idle, user, answer('  \n '), idle)
  expect(latest.finalMessage()).toBeUndefined()
  expect(latest.reported()).toBe(false)
})

test('agent text clears an earlier Provider error', () => {
  const error = JSON.stringify({ type: 'result', is_error: true, result: 'offline' })
  expect(turn(user, error).trouble()).toMatchObject({ cause: 'provider', reason: 'offline' })
  const recovered = turn(user, error, answer('Done'), idle)
  expect(recovered.trouble()).toBeUndefined()
  expect(recovered.reported()).toBe(true)
})

test('a sign-in error belongs to the turn that produced it', () => {
  const error = JSON.stringify({ type: 'assistant', error: 'authentication_failed' })
  expect(turn(user, error).trouble()).toMatchObject({ agent: 'claude', cause: 'sign-in' })
  expect(turn(user, error, user, answer('Done')).trouble()).toBeUndefined()
})

test('a usage limit carries its reset time', () => {
  const limit = JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', resetsAt: 1800000000 },
  })
  expect(turn(user, limit).trouble()).toMatchObject({
    cause: 'usage-limit',
    resetsAt: new Date(1800000000000).toISOString(),
  })
})

test('the latest start supersedes previous completion and reply signals', () => {
  expect(turn(idle).latest()).toMatchObject({ started: false, completed: true })
  expect(turn(user, answer('old'), idle, user).latest()).toMatchObject({
    started: true,
    completed: false,
    reply: undefined,
  })
  expect(turn(user, answer('old'), idle, user, idle).latest().reply).toBeUndefined()
  expect(turn(user, answer('Done'), idle).latest().reply).toMatchObject({
    text: 'Done',
    done: true,
  })
})

test('a reply can have text before the Provider marks it complete', () => {
  const line = JSON.stringify({
    method: 'item/agentMessage/delta',
    params: { itemId: 'a', delta: 'Partial' },
  })
  const latest = runTurn(codexAgent('codex'), [{ line, offset: 0 }], '/repo').latest()
  expect(latest.reply).toMatchObject({ text: 'Partial', done: false })
})

test('a failed turn cannot supply a summary, even after sending text', () => {
  const error = JSON.stringify({ type: 'result', is_error: true, result: 'offline' })
  expect(turn(user, answer('Partial'), error).latest().reply).toBeUndefined()
  const auth = JSON.stringify({ type: 'assistant', error: 'authentication_failed' })
  expect(turn(user, auth, idle).latest().reason).toContain('isn’t signed in')
})

test('an interruption discards earlier text until a new reply arrives', () => {
  const limit = JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected' },
  })
  const lines = [user, answer('Partial'), limit, idle]
  expect(turn(...lines).latest()).toMatchObject({
    interrupted: true,
    reply: undefined,
    reason: expect.stringContaining('usage limit'),
  })
  expect(turn(...lines, answer('Recovered'), idle).latest()).toMatchObject({
    interrupted: false,
    reply: { text: 'Recovered' },
    reason: undefined,
  })
})

test('sign-in takes priority but recovery requires text after the last interruption', () => {
  const auth = JSON.stringify({ type: 'assistant', error: 'authentication_failed' })
  const limit = JSON.stringify({ type: 'assistant', error: 'rate_limit' })
  const attempt = turn(user, auth, answer('Partial'), limit, idle)
  expect(attempt.trouble()?.cause).toBe('sign-in')
  expect(attempt.latest()).toMatchObject({ interrupted: true, reply: undefined })
})
