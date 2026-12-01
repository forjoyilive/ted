import { parentPort, workerData } from 'node:worker_threads'
import { reader } from '@ted/protocol/parse'
import { checkStore } from './files.ts'
import { trimChangesets } from './trim-changesets.ts'

const read = reader()
const job = read.object(workerData, 'workerData')
const directory = read.string(job, 'directory')
try {
  const result =
    read.string(job, 'job') === 'check'
      ? await checkStore(directory)
      : await trimChangesets(
          directory,
          job.atLeastBytes === undefined ? {} : { atLeastBytes: read.number(job, 'atLeastBytes') },
        )
  parentPort?.postMessage({ result })
} catch (error) {
  parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
}
