import { execFile } from 'node:child_process'
import { rmSync, writeSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { Session } from 'node:inspector/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { parentPort, workerData } from 'node:worker_threads'

interface WatchdogData {
  beats: Int32Array
  file: string
  warnMs: number
  killMs: number
  pid: number
  pauseMs: number
  sampleDir: string | undefined
}

interface CallFrame {
  functionName: string
  url: string
  location: { scriptId: string; lineNumber: number }
}

const { beats, file, warnMs, killMs, pid, pauseMs, sampleDir } = workerData as WatchdogData
const recoverMs = 2_000
let doing = 'loading the test file or running beforeAll'
parentPort?.on('message', (label: string) => {
  doing = label
})

function frameLine(frame: CallFrame, scripts: Map<string, string>): string {
  const url = frame.url || scripts.get(frame.location.scriptId) || '<unknown>'
  const where = url.replace(/^file:\/\//, '')
  return `    at ${frame.functionName || '<anonymous>'} (${where}:${frame.location.lineNumber + 1})`
}

const nativeLines = 120

async function nativeStack(): Promise<string> {
  if (!sampleDir) return ''
  const file = join(sampleDir, 'sample.txt')
  try {
    await mkdir(sampleDir, { recursive: true, mode: 0o700 })
    await promisify(execFile)('/usr/bin/sample', [String(pid), '2', '-mayDie', '-file', file], {
      timeout: 20_000,
    })
    const lines = (await readFile(file, 'utf8')).split('\n')
    const start = lines.findIndex((line) => line.includes('com.apple.main-thread'))
    if (start < 0) return ''
    const end = lines.findIndex((line, i) => i > start && /^ {4}\d+ Thread_/.test(line))
    const main = lines.slice(start, end < 0 ? undefined : end).slice(0, nativeLines)
    return `\n    Native stack of the test thread (/usr/bin/sample):\n${main.join('\n')}`
  } catch (error) {
    return `\n    (no native stack: ${error instanceof Error ? error.message : String(error)})`
  } finally {
    await rm(sampleDir, { recursive: true, force: true })
  }
}

async function mainThreadStack(): Promise<string> {
  return (
    (await javaScriptStack()) ??
    `    (stuck outside JavaScript, in a native or synchronous system call)${await nativeStack()}`
  )
}

async function javaScriptStack(): Promise<string | undefined> {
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
    if (!frames) return undefined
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
    for (let waited = 0; waited < recoverMs && Atomics.load(beats, 0) === seen; waited += 250)
      await sleep(250)
    if (Atomics.load(beats, 0) !== seen) {
      say(
        `TED_TEST_STALL: the test thread of ${file} was blocked for ${seconds} s while ${doing}, then recovered, so its process keeps running. It was running:\n${stack}`,
      )
      busy = false
      return
    }
    say(
      `TED_TEST_STALL: the test thread of ${file} was blocked for ${seconds} s while ${doing}, so Vitest’s timeouts could not fire. Stopping this test file’s process. It was running:\n${stack}`,
    )
    if (sampleDir) rmSync(sampleDir, { recursive: true, force: true })
    process.kill(pid, 'SIGKILL')
    return
  }
  say(
    `TED_TEST_STALL: the test thread of ${file} has been blocked for ${seconds} s while ${doing}. It is running:\n${stack}`,
  )
  warned = true
  busy = false
}, 250)
