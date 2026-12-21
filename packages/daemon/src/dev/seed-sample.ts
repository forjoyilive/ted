import { edition, sampleHome, tedEnv } from '@ted/protocol'
import { closeInheritedFds } from '../inherited-fds.ts'
import { demoHome, seedDemoFromCli } from './demo.ts'

closeInheritedFds()

// The app runs this in a process of its own to prepare the sample data before opening it.
const home = edition === 'dev' && tedEnv('TED_DEMO') === '1' ? demoHome() : sampleHome()
await seedDemoFromCli(home, process.argv.includes('--reset'))
process.exit(0)
