import { expect, test } from 'vitest'
import { claudeAgent } from '../src/agents/claude.ts'
import { runTurn } from '../src/tasks/run-turn.ts'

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
