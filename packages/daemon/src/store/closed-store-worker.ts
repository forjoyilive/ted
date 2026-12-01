import { parentPort, workerData } from 'node:worker_threads'
import { reader } from '@ted/protocol/parse'
import { checkStore } from './files.ts'
import { trimChangesets } from './trim-changesets.ts'

const read = reader()
const job = read.object(workerData, 'workerData')
const directory = read.string(job, 'directory')

async function run() {
  const name = read.string(job, 'job')
  if (name === 'check') return checkStore(directory)
  if (name === 'trim') {
    return trimChangesets(
      directory,
      job.atLeastBytes === undefined ? {} : { atLeastBytes: read.number(job, 'atLeastBytes') },
    )
  }
  throw new Error(`the store worker has no job named ${name}`)
}

try {
  parentPort?.postMessage({ result: await run() })
} catch (error) {
  parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
}
