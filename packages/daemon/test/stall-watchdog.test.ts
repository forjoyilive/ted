import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { expect, test } from 'vitest'

const fixture = new URL('./fixtures/stalled-thread.ts', import.meta.url).pathname

test('a blocked test thread is reported with its stack and its process is stopped', async () => {
  const child = spawn(process.execPath, [fixture], {
    env: process.env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr += text
  })
  const [code, signal] = await once(child, 'exit')
  expect({ code, signal }).toEqual({ code: null, signal: 'SIGKILL' })
  expect(stderr).toMatch(/has been blocked for \d+ s while running “a stuck test”/)
  expect(stderr).toMatch(/was blocked for \d+ s while running “a stuck test”, so Vitest’s timeouts/)
  expect(stderr).toContain('at spinForever (')
  expect(stderr).toContain('stalled-thread.ts:')
})
