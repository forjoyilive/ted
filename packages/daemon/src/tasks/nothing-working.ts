import type { Task } from '@ted/protocol'
import type { Clock, Timer } from '../clock.ts'

export const nothingWorkingAfterMs = 5 * 60_000
export const nothingWorkingCheckEveryMs = 30_000

export type NothingWorkingView = Pick<
  Task,
  'stage' | 'archived' | 'status' | 'preparation' | 'markers' | 'checksActive' | 'runs'
>

export function looksIdle(task: NothingWorkingView): boolean {
  return (
    task.stage !== 'backlog' &&
    task.stage !== 'done' &&
    task.archived === undefined &&
    task.status === undefined &&
    task.preparation === undefined &&
    task.checksActive !== true &&
    !task.markers.some((m) => m.kind === 'needs-planning' || m.kind === 'preparing') &&
    task.runs.every((run) => run.state === 'finished')
  )
}

export interface NothingWorkingWatch {
  check(): void
  stop(): void
}

export function watchNothingWorking({
  clock,
  taskIds,
  idle,
  mark,
  afterMs = nothingWorkingAfterMs,
  checkEveryMs = nothingWorkingCheckEveryMs,
}: {
  clock: Clock
  taskIds: () => readonly string[]
  idle: (taskId: string) => boolean
  mark: (taskId: string, on: boolean) => void
  afterMs?: number
  checkEveryMs?: number
}): NothingWorkingWatch {
  const since = new Map<string, number>()
  const marked = new Set<string>()
  const unmark = (taskId: string) => {
    since.delete(taskId)
    if (marked.delete(taskId)) mark(taskId, false)
  }
  function check(): void {
    const now = clock.now()
    const seen = new Set<string>()
    for (const taskId of taskIds()) {
      seen.add(taskId)
      if (!idle(taskId)) {
        unmark(taskId)
        continue
      }
      const first = since.get(taskId) ?? now
      since.set(taskId, first)
      if (now - first < afterMs || marked.has(taskId)) continue
      marked.add(taskId)
      mark(taskId, true)
    }
    for (const taskId of since.keys()) if (!seen.has(taskId)) unmark(taskId)
  }
  const timer: Timer = clock.interval(check, checkEveryMs)
  timer.unref()
  return {
    check,
    stop: () => timer.cancel(),
  }
}
