import { getWorkerArgs, makeWorker } from '@livestore/adapter-node/worker'
import { reader } from '@ted/protocol/parse'
import { redactSecrets } from '../redact.ts'
import { eventCount } from './files.ts'
import { announceLeaderThread } from './leader-thread.ts'
import { sendOpenProgress } from './progress.ts'
import { schema } from './schema.ts'
import { markEventsSynced } from './sync-head.ts'

const read = reader()
const args = read.object(getWorkerArgs().extraArgs, 'extraArgs')
const directory = read.string(args, 'directory')
announceLeaderThread(read.string(args, 'leaderChannel'))
if (read.boolean(args, 'countEvents')) {
  sendOpenProgress(read.string(args, 'progressChannel'), await eventCount(directory))
}
const marked = await markEventsSynced(directory)
if (marked.kind === 'failed') {
  console.error(
    redactSecrets(
      `marking the event log as synced failed, so LiveStore keeps every event in memory: ${marked.reason}`,
    ),
  )
}
makeWorker({ schema })
