import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openStore } from '../packages/daemon/src/store/open.ts'

const opens = Number(process.argv[2] ?? 5)
if (!Number.isInteger(opens) || opens < 1) {
  console.error('usage: node scripts/store-open-cpu.ts [number of opens]')
  process.exit(1)
}

const ms = (usage: NodeJS.CpuUsage) => Math.round((usage.user + usage.system) / 1000)
const base = await mkdtemp(path.join(tmpdir(), 'ted-store-open-cpu-'))
try {
  for (let i = 0; i < opens; i++) {
    const cpuStart = process.cpuUsage()
    const wallStart = performance.now()
    const store = await openStore({ directory: path.join(base, String(i)) })
    const openCpu = ms(process.cpuUsage(cpuStart))
    const openWall = Math.round(performance.now() - wallStart)
    await store.close()
    console.log(`open ${i + 1}: ${openCpu} ms CPU, ${openWall} ms wall`)
  }
} finally {
  await rm(base, { recursive: true, force: true })
}
