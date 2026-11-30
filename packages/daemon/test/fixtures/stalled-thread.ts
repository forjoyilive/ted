import { startStallWatchdog } from '../support/stall-watchdog.ts'

const watchdog = startStallWatchdog({ file: 'stalled-thread.ts', warnMs: 500, killMs: 3_000 })
watchdog?.doing('running “a stuck test”')

function spinForever() {
  for (;;) {}
}

setTimeout(spinForever, 300)
