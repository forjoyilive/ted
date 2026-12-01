import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'

const stalled = new URL('./fixtures/stalled-thread.ts', import.meta.url).pathname
const recovering = new URL('./fixtures/recovering-thread.ts', import.meta.url).pathname

async function startFixture(fixture: string) {
  const home = await mkdtemp(path.join(tmpdir(), 'ted-watchdog-test-'))
  const child = spawn(process.execPath, [fixture], {
    env: { ...process.env, TMPDIR: home },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  const listeners = new Set<() => void>()
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr += text
    for (const listener of listeners) listener()
  })
  const exited = once(child, 'exit')
  return {
    child,
    home,
    exited,
    stderr: () => stderr,
    async waitFor(pattern: RegExp) {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const check = () => {
            if (pattern.test(stderr)) resolve()
          }
          listeners.add(check)
          check()
        }),
      ])
    },
  }
}

test('a blocked test thread is reported with its stack and its process is stopped', async () => {
  const fixture = await startFixture(stalled)
  try {
    const [code, signal] = await fixture.exited
    expect({ code, signal }).toEqual({ code: null, signal: 'SIGKILL' })
    const stderr = fixture.stderr()
    expect(stderr).toMatch(/has been blocked for \d+ s while running “a stuck test”/)
    expect(stderr).toMatch(
      /was blocked for \d+ s while running “a stuck test”, so Vitest’s timeouts/,
    )
    expect(stderr).toContain('at spinForever (')
    expect(stderr).toContain('stalled-thread.ts:')
    expect(await readdir(fixture.home)).toEqual([])
  } finally {
    await rm(fixture.home, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'darwin')(
  'a thread that recovers while its native stack is sampled keeps running and leaves no sample behind',
  async () => {
    const fixture = await startFixture(recovering)
    try {
      await fixture.waitFor(/then recovered, so its process keeps running/)
      const stderr = fixture.stderr()
      expect(stderr).toContain('Native stack of the test thread (/usr/bin/sample)')
      expect(stderr).toMatch(/blocked for \d+ s while running “a slow test”, then recovered/)
      fixture.child.kill('SIGTERM')
      const [code, signal] = await fixture.exited
      expect({ code, signal }).toEqual({ code: 0, signal: null })
      expect(await readdir(fixture.home)).toEqual([])
    } finally {
      fixture.child.kill('SIGKILL')
      await rm(fixture.home, { recursive: true, force: true })
    }
  },
)
