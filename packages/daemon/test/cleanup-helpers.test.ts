import { expect, test } from 'vitest'
import type { DaemonCloseStep, RunningDaemon } from '../src/daemon.ts'
import { cleanUpAll, stopDaemonWithin } from './helpers.ts'

const never = () => new Promise<void>(() => {})

test('a daemon that does not stop in time fails naming the step it was on', async () => {
  const daemon: RunningDaemon = {
    port: 0,
    appToken: '',
    reporting: () => false,
    stop(onStep?: (step: DaemonCloseStep) => void) {
      onStep?.('connections')
      onStep?.('services')
      return never()
    },
  }
  await expect(stopDaemonWithin(daemon, 50)).rejects.toThrow(
    'the daemon did not stop within 0.05 s; it was at its “services” step',
  )
})

test('cleanup runs every step, keeps earlier failures and names the step that ran out of time', async () => {
  const ran: string[] = []
  const failure = new Error('the daemon did not stop')
  const cleaning = cleanUpAll(
    [
      [
        'stopping the daemon',
        async () => {
          ran.push('stop')
          throw failure
        },
      ],
      [
        'removing the home',
        () => {
          ran.push('home')
          return never()
        },
      ],
      [
        'removing the scratch folder',
        async () => {
          ran.push('scratch')
        },
      ],
    ],
    100,
  )
  await expect(cleaning).rejects.toBeInstanceOf(AggregateError)
  await expect(cleaning).rejects.toMatchObject({
    errors: [
      { message: 'the daemon did not stop' },
      { message: 'cleanup did not finish within 0.1 s; it was at “removing the home”' },
    ],
  })
  expect(ran).toEqual(['stop', 'home'])
})

test('cleanup with one failing step rethrows that failure after the other steps run', async () => {
  const ran: string[] = []
  await expect(
    cleanUpAll([
      [
        'stopping the daemon',
        async () => {
          throw new Error('stop failed')
        },
      ],
      [
        'removing the home',
        async () => {
          ran.push('home')
        },
      ],
    ]),
  ).rejects.toThrow('stop failed')
  expect(ran).toEqual(['home'])
})
