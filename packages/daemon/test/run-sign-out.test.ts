import type { AgentKind } from '@ted/protocol'
import { expect, test } from 'vitest'
import { createRunSignOuts } from '../src/health/run-sign-out.ts'

interface Login {
  stamp?: string
  changedAt?: number
}

function setup(...waiting: string[]) {
  const attempts: AgentKind[] = []
  const login: Login = {}
  const signOuts = createRunSignOuts({
    fromReason(kind, reason) {
      if (kind === 'pi' && reason === 'Pi needs OpenAI') return { provider: 'OpenAI' }
      return reason === 'Codex is signed out' ? {} : undefined
    },
    changedAt: () => login.changedAt,
    hasStampReader: (kind) => kind === 'codex',
    stamp: (kind) => (kind === 'codex' ? login.stamp : undefined),
    probeRun(kind) {
      attempts.push(kind)
      return waiting.shift()
    },
  })
  return { signOuts, login, attempts }
}

test('a failed Run keeps its Provider signed out until a Run gets through', () => {
  const { signOuts, attempts } = setup()
  signOuts.failed('pi', 'OpenAI')
  signOuts.checked('pi', true)
  expect(attempts).toEqual([])
  expect(signOuts.gotThrough('codex')).toBe(false)
  expect(signOuts.current('pi')).toEqual({ provider: 'OpenAI' })
  expect(signOuts.gotThrough('pi')).toBe(true)
  expect(signOuts.current('pi')).toBeUndefined()
})

test('a changed stamp tries one Run once login is ready, even if the first stamp was missing', () => {
  const { signOuts, attempts, login } = setup('first')
  signOuts.failed('codex')
  signOuts.checkAgain('codex')
  signOuts.checked('codex', true)
  login.stamp = 'new'
  signOuts.checked('codex', false)
  expect(attempts).toEqual([])
  signOuts.checked('codex', true)
  signOuts.checked('codex', true)
  expect(attempts).toEqual(['codex'])
  expect(signOuts.current('codex')).toBeDefined()
  signOuts.failed('codex')
  expect(signOuts.testEnded('codex', 'first')).toBe(false)
  signOuts.checked('codex', true)
  expect(attempts).toEqual(['codex'])
  expect(signOuts.current('codex')).toBeDefined()
})

test('Check again without stamp support tries one Run and retries only its unanswered ending', () => {
  const { signOuts, attempts } = setup('first', 'second')
  signOuts.failed('pi', 'OpenAI')
  signOuts.checkAgain('pi')
  signOuts.checked('pi', false)
  expect(attempts).toEqual([])
  signOuts.checked('pi', true)
  signOuts.checked('pi', true)
  expect(signOuts.testEnded('pi', 'other')).toBe(false)
  expect(attempts).toEqual(['pi'])
  expect(signOuts.testEnded('pi', 'first')).toBe(false)
  expect(attempts).toEqual(['pi', 'pi'])
  expect(signOuts.current('pi')).toEqual({ provider: 'OpenAI' })
  expect(signOuts.testEnded('pi', 'second')).toBe(true)
  expect(signOuts.current('pi')).toBeUndefined()
})

test('a changed sign-in with no Run waiting clears the mark immediately', () => {
  const { signOuts, attempts, login } = setup()
  login.stamp = 'old'
  signOuts.failed('codex')
  login.stamp = 'new'
  signOuts.checked('codex', true)
  expect(attempts).toEqual(['codex'])
  expect(signOuts.current('codex')).toBeUndefined()
})

test('restart restores the model provider and ignores unrelated pauses', () => {
  const { signOuts } = setup()
  signOuts.restore('pi', 'Pi needs OpenAI', undefined)
  signOuts.restore('codex', 'Offline', undefined)
  expect(signOuts.current('pi')).toEqual({ provider: 'OpenAI' })
  expect(signOuts.current('codex')).toBeUndefined()
})

test('restart tries a sign-in changed after the pause even when the current stamp stays the same', () => {
  const paused = '2026-12-01T00:00:00Z'
  for (const elapsed of [0, 1]) {
    const { signOuts, attempts, login } = setup('first')
    login.stamp = 'current'
    login.changedAt = Date.parse(paused) + elapsed
    signOuts.restore('codex', 'Codex is signed out', paused)
    expect(signOuts.current('codex')).toBeDefined()
    signOuts.checked('codex', true)
    signOuts.checked('codex', true)
    expect(attempts).toEqual(elapsed === 0 ? [] : ['codex'])
  }
})
