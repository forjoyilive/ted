import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { setFlagsFromString } from 'node:v8'

const { values } = parseArgs({
  options: {
    processes: { type: 'string', default: '20' },
    opens: { type: 'string', default: '30' },
    child: { type: 'boolean', default: false },
    'with-code-gc': { type: 'boolean', default: false },
  },
})

if (values.child) {
  const { openStore } = await import('../packages/daemon/src/store/index.ts')
  if (values['with-code-gc']) setFlagsFromString('--wasm-code-gc')
  const directory = await mkdtemp(path.join(tmpdir(), 'ted-wasm-repro-'))
  try {
    for (let open = 0; open < Number(values.opens); open++) {
      const store = await openStore({ directory: path.join(directory, String(open % 3)) })
      await store.close()
    }
    const { rss, heapUsed } = process.memoryUsage()
    console.log(`rss ${Math.round(rss / 2 ** 20)} MB, heap ${Math.round(heapUsed / 2 ** 20)} MB`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
} else {
  const script = fileURLToPath(import.meta.url)
  let crashed = 0
  for (let run = 0; run < Number(values.processes); run++) {
    const result = await new Promise<{
      code: number | null
      signal: string | null
      output: string
    }>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          script,
          '--child',
          '--opens',
          values.opens,
          ...(values['with-code-gc'] ? ['--with-code-gc'] : []),
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      let output = ''
      child.stdout.on('data', (chunk: Buffer) => (output += chunk))
      child.stderr.on('data', (chunk: Buffer) => (output += chunk))
      child.on('close', (code, signal) => resolve({ code, signal, output }))
    })
    const failed = result.code !== 0
    if (failed) crashed++
    const last = result.output.trim().split('\n').at(-1) ?? ''
    console.log(
      `process ${run + 1}: ${failed ? `failed (${result.signal ?? `exit ${result.code}`})` : 'ok'} · ${last}`,
    )
    if (failed && /Check failed|Fatal error/.test(result.output)) {
      console.log(result.output.split('\n').slice(0, 12).join('\n'))
    }
  }
  console.log(`${crashed} of ${values.processes} processes failed on Node ${process.version}`)
  process.exitCode = crashed === 0 ? 0 : 1
}
