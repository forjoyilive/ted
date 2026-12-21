import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface PsRow {
  pid: number
  ppid: number
  cpuPercent: number
  memoryBytes: number
  command: string
}

export async function readProcesses(): Promise<PsRow[]> {
  const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid=,pcpu=,rss=,comm='], {
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  return stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line)
    if (!match) return []
    const [, pid = '', ppid = '', cpu = '', rss = '', command = ''] = match
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        cpuPercent: Number(cpu),
        memoryBytes: Number(rss) * 1024,
        command: path.basename(command.trim()),
      },
    ]
  })
}
