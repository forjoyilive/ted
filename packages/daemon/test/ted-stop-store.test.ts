import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { openStore } from '../src/store/index.ts'

test('a Task Lead Ted stopped at a quit keeps Resume after the user leaves it, even when its host ended with code 143', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ted-stop-store-'))
  const store = await openStore({ directory })
  try {
    const created = await store.createTask({ title: 'Stopped by the quit' })
    store.startTask({
      taskId: created.id,
      stage: 'work',
      branch: 'stopped-by-quit',
      worktree: directory,
      entry: { layers: [], order: [{ stage: 'work', enabled: true }] },
      repo: { name: 'widgets', repo: 'acme/widgets', copied: [], skipped: [] },
    })
    store.startRun({ id: 'lead', taskId: created.id, agent: 'claude', prompt: '', cwd: directory })
    const task = () => store.listTasks().find((t) => t.id === created.id)
    expect(store.leadStoppedByTed(created.id, 'lead')).toBe(false)

    store.taskStoppedByTed(created.id, 'lead', 'quit')
    store.recordRunOutput('lead', {
      toOffset: 0,
      state: 'finished',
      ending: { how: 'exited', code: 143, errorLines: [], at: new Date().toISOString() },
    })
    expect(task()?.canResume).toBe(true)
    expect(store.tedStops().map((t) => t.id)).toEqual([created.id])

    store.answerTedStop(created.id, 'leave')
    expect(store.tedStopPending(created.id)).toBe(false)
    expect(store.leadStoppedByTed(created.id, 'lead')).toBe(true)
    expect(task()).toMatchObject({
      canResume: true,
      activity: 'The Task Lead has stopped. Resume to carry on.',
    })
    expect(store.tedStops()).toEqual([])
  } finally {
    await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
