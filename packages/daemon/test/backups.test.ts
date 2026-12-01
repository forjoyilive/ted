import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { type Backups, createBackups, displayPath } from '../src/backups.ts'
import { makeTempHome } from './helpers.ts'

let home: string
let cleanup: () => Promise<void>
let now: Date
let backups: Backups

beforeEach(async () => {
  ;({ home, cleanup } = await makeTempHome())
  now = new Date(2026, 10, 1, 9, 0)
  backups = createBackups({ home, version: '1.0.0', now: () => now })
})

afterEach(async () => {
  await cleanup()
})

let exports = 0
const eventlog = (text: string) => async () => {
  exports++
  return { fileName: 'eventlog@6.db', data: new TextEncoder().encode(text) }
}
const nextDay = () => {
  now = new Date(now.getTime() + 24 * 60 * 60 * 1000)
}

async function addAttachment(hash: string, content: string): Promise<void> {
  await mkdir(path.join(home, 'attachments'), { recursive: true })
  await writeFile(path.join(home, 'attachments', hash), content)
}

describe('daily backups', () => {
  test('takes one backup a day of the event log, exporting it only then, and keeps the last five', async () => {
    exports = 0
    for (let day = 1; day <= 9; day++) {
      expect(await backups.takeDaily(eventlog(`day ${day}`))).toBeDefined()
      expect(await backups.takeDaily(eventlog(`day ${day} again`))).toBeUndefined()
      nextDay()
    }
    expect(exports).toBe(9)

    const daily = (await backups.list()).filter((b) => b.kind === 'daily')
    expect(daily.map((b) => b.name)).toEqual([
      'daily-20261109',
      'daily-20261108',
      'daily-20261107',
      'daily-20261106',
      'daily-20261105',
    ])
    const newest = path.join(home, 'backups', 'daily-20261109', 'store', 'ted')
    expect(await readFile(path.join(newest, 'eventlog@6.db'), 'utf8')).toBe('day 9')
    expect(daily[0]).toMatchObject({
      dataFrom: '1.0.0',
      takenAt: new Date(2026, 10, 9, 9).toISOString(),
    })
  })

  test('shares each attachment file once, by hash, skips links and drops ones no backup lists', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'ted-outside-'))
    await writeFile(path.join(outside, 'secret'), 'not an attachment')
    await mkdir(path.join(home, 'attachments'), { recursive: true })
    await symlink(path.join(outside, 'secret'), path.join(home, 'attachments', 'ccc'))
    await addAttachment('aaa', 'first file')
    await backups.takeDaily(eventlog('one'))
    const copy = path.join(home, 'backups', 'attachments', 'aaa')
    const firstCopy = await stat(copy)

    nextDay()
    await addAttachment('bbb', 'second file')
    await backups.takeDaily(eventlog('two'))

    expect((await stat(copy)).ino).toBe(firstCopy.ino)
    expect((await stat(copy)).mtimeMs).toBe(firstCopy.mtimeMs)
    expect(await readFile(path.join(home, 'backups', 'attachments', 'bbb'), 'utf8')).toBe(
      'second file',
    )
    expect(await readdir(path.join(home, 'backups'))).not.toContain('aaa')
    expect(await readdir(path.join(home, 'backups', 'attachments'))).not.toContain('ccc')

    await rm(path.join(home, 'attachments', 'aaa'))
    for (let day = 0; day < 7; day++) {
      nextDay()
      await backups.takeDaily(eventlog('later'))
    }
    expect(await readdir(path.join(home, 'backups', 'attachments'))).toEqual(['bbb'])
    await rm(outside, { recursive: true, force: true })
  })

  test('pruning never follows a link in place of a backup folder', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'ted-outside-'))
    const manifest = {
      kind: 'daily',
      takenAt: new Date(2020, 0, 1).toISOString(),
      takenBy: '0.1.0',
    }
    await writeFile(path.join(outside, 'backup.json'), JSON.stringify(manifest))
    await mkdir(path.join(home, 'backups'), { recursive: true })
    await symlink(outside, path.join(home, 'backups', 'daily-20200101'))

    for (let day = 0; day < 6; day++) {
      await backups.takeDaily(eventlog('day'))
      nextDay()
    }

    expect(await readdir(outside)).toEqual(['backup.json'])
    await rm(outside, { recursive: true, force: true })
  })

  test('a linked backups/attachments folder is neither written to nor pruned', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'ted-outside-'))
    await writeFile(path.join(outside, 'abc123'), 'not a backup')
    await mkdir(path.join(home, 'backups'), { recursive: true })
    await symlink(outside, path.join(home, 'backups', 'attachments'))
    await addAttachment('aaa', 'first file')

    await expect(backups.takeDaily(eventlog('one'))).rejects.toThrow('isn’t a folder')

    expect(await readdir(outside)).toEqual(['abc123'])
    await rm(outside, { recursive: true, force: true })
  })

  test('a failure names the reason in plain words', async () => {
    await writeFile(path.join(home, 'backups'), 'not a folder')

    await expect(backups.takeDaily(eventlog('one'))).rejects.toThrow(
      `${displayPath(path.join(home, 'backups'))} isn’t a folder`,
    )
  })
})

describe('pre-update backups', () => {
  test('copy only the event log and ted-store.json, and never through a linked folder', async () => {
    const store = path.join(home, 'store')
    await mkdir(path.join(store, 'ted'), { recursive: true })
    await writeFile(path.join(store, 'ted-store.json'), '{}')
    await writeFile(path.join(store, 'ted', 'eventlog@6.db'), 'events')
    await writeFile(path.join(store, 'ted', 'stateabc@6.db'), 'state')

    const first = await backups.takePreUpdate('1.0.0')
    const copied = path.join(home, 'backups', first.name, 'store')
    expect((await readdir(copied)).sort()).toEqual(['ted', 'ted-store.json'])
    expect(await readdir(path.join(copied, 'ted'))).toEqual(['eventlog@6.db'])

    const outside = await mkdtemp(path.join(tmpdir(), 'ted-outside-'))
    await writeFile(path.join(outside, 'eventlog@6.db'), 'not Ted’s')
    await rm(path.join(store, 'ted'), { recursive: true })
    await symlink(outside, path.join(store, 'ted'))
    now = new Date(now.getTime() + 1000)

    const second = await backups.takePreUpdate('1.0.0')
    expect(await readdir(path.join(home, 'backups', second.name, 'store'))).toEqual([
      'ted-store.json',
    ])
    await rm(outside, { recursive: true, force: true })
  })
})
