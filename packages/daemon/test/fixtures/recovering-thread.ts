import { execFileSync } from 'node:child_process'
import { startStallWatchdog } from '../support/stall-watchdog.ts'

const watchdog = startStallWatchdog({
  file: 'recovering-thread.ts',
  warnMs: 500,
  killMs: 500,
  pauseMs: 300,
})
watchdog?.doing('running “a slow test”')

process.on('SIGTERM', async () => {
  await watchdog?.stop()
  process.exit(0)
})

setTimeout(() => {
  execFileSync('/bin/sh', [
    '-c',
    'until ls "$TMPDIR"/ted-stall-*/sample.txt >/dev/null 2>&1; do sleep 0.05; done',
  ])
}, 300)
setInterval(() => {}, 1_000)
