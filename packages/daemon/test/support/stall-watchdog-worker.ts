import { writeSync } from 'node:fs'
import { Session } from 'node:inspector/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'

interface WatchdogData {
  beats: Int32Array
  file: string
  warnMs: number
  killMs: number
  pid: number
}

interface CallFrame {
  functionName: string
  url: string
  location: { scriptId: string; lineNumber: number }
}

const { beats, file, warnMs, killMs, pid } = workerData as WatchdogData
const pauseMs = 5_000
let doing = 'loading the test file or running beforeAll'
parentPort?.on('message', (label: string) => {
  doing = label
})

function frameLine(frame: CallFrame, scripts: Map<string, string>): string {
  const url = frame.url || scripts.get(frame.location.scriptId) || '<unknown>'
  const where = url.replace(/^file:\/\//, '')
  return `    at ${frame.functionName || '<anonymous>'} (${where}:${frame.location.lineNumber + 1})`
}

async function mainThreadStack(): Promise<string> {
  const session = new Session()
  try {
    session.connectToMainThread()
    const scripts = new Map<string, string>()
    session.on('Debugger.scriptParsed', (message) => {
      scripts.set(message.params.scriptId, message.params.url)
    })
    const paused = new Promise<CallFrame[]>((resolve) => {
      session.once('Debugger.paused', (message) => resolve(message.params.callFrames))
    })
    const frames = await Promise.race([
      (async () => {
        await session.post('Debugger.enable')
        await session.post('Debugger.pause')
        return paused
      })(),
      sleep(pauseMs).then(() => undefined),
    ])
    if (!frames) return '    (stuck outside JavaScript, in a native or synchronous system call)'
    await session.post('Debugger.resume').catch(() => undefined)
    return frames
      .slice(0, 20)
      .map((frame) => frameLine(frame, scripts))
      .join('\n')
  } catch (error) {
    return `    (no stack: ${error instanceof Error ? error.message : String(error)})`
  } finally {
    session.disconnect()
  }
}

function say(text: string) {
  try {
    writeSync(2, `${text}\n`)
  } catch {}
}

let seen = Atomics.load(beats, 0)
let changedAt = performance.now()
let warned = false
let busy = false

setInterval(async () => {
  const beat = Atomics.load(beats, 0)
  if (beat !== seen) {
    seen = beat
    changedAt = performance.now()
    warned = false
    return
  }
  if (busy) return
  const blocked = performance.now() - changedAt
  if (blocked < warnMs || (warned && blocked < killMs)) return
  busy = true
  const seconds = Math.round(blocked / 1000)
  const stack = await mainThreadStack()
  if (blocked >= killMs) {
    say(
      `TED_TEST_STALL: the test thread of ${file} was blocked for ${seconds} s while ${doing}, so Vitest’s timeouts could not fire. Stopping this test file’s process. It was running:\n${stack}`,
    )
    process.kill(pid, 'SIGKILL')
    return
  }
  say(
    `TED_TEST_STALL: the test thread of ${file} has been blocked for ${seconds} s while ${doing}. It is running:\n${stack}`,
  )
  warned = true
  busy = false
}, 250)
