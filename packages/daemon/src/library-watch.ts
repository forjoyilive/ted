import { mkdir } from 'node:fs/promises'
import type { DaemonEvent } from '@ted/protocol'
import { contentVersion, readLayerDirectory } from './workflow/layers.ts'
import type { Workflows } from './workflow/workflows.ts'

export interface LibraryWatch {
  saving(): void
  saveFailed(): void
  saw(version: string): void
  close(): void
}

export interface LibraryWatchOptions {
  pollMs?: number
}

// fs.watch on a macOS folder uses FSEvents, whose close() blocks the main thread for
// seconds under load, so outside edits are found by re-reading the Library instead.
export async function watchLibrary(
  options: LibraryWatchOptions & {
    libraryDir: string
    workflows: Pick<Workflows, 'inherited'>
    emit: (event: DaemonEvent) => void
  },
): Promise<LibraryWatch> {
  await mkdir(options.libraryDir, { recursive: true })
  const read = async () => {
    const files = await readLayerDirectory(options.libraryDir)
    return files && contentVersion(files)
  }
  let seen = await read()
  let timer: NodeJS.Timeout | undefined
  let closed = false
  let saved = 0
  let inSave = false
  const refresh = async () => {
    if (inSave) return
    const before = saved
    try {
      const version = await read()
      if (closed || saved !== before || version === seen) return
      await options.workflows.inherited()
      if (closed || saved !== before) return
      seen = version
      options.emit({ type: 'library-changed', ...(version && { version }) })
    } catch (error) {
      console.error('couldn’t read the Library:', error)
    }
  }
  const next = () => {
    if (closed) return
    timer = setTimeout(() => void refresh().then(next), options.pollMs ?? 1000).unref()
  }
  next()
  return {
    saving() {
      inSave = true
      saved += 1
    },
    saveFailed() {
      inSave = false
      saved += 1
    },
    saw(version) {
      seen = version
      saved += 1
      inSave = false
    },
    close() {
      closed = true
      clearTimeout(timer)
    },
  }
}
