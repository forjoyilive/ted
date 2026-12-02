import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  commitDiff,
  findCommits,
  headCommit,
  isAncestor,
  mergeConflicts,
  ownCommits,
  workingChanges,
  workingTree,
} from '../src/git.ts'
import { worktreeReads } from '../src/tasks/worktree-reads.ts'

const run = promisify(execFile)
let dir: string
let repo: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ted-working-changes-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const git = async (...args: string[]) =>
  (
    await run('git', args, {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'T',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 'T',
        GIT_COMMITTER_EMAIL: 't@example.com',
      },
    })
  ).stdout.trim()

const write = async (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true })
    await writeFile(path.join(repo, name), text)
  }
}

const commit = async (files: Record<string, string>, message: string) => {
  await write(files)
  await git('add', '-A')
  await git('commit', '-qm', message)
  return git('rev-parse', 'HEAD')
}

async function taskBranch() {
  await git('init', '-q', '--initial-branch=main')
  await commit(
    {
      'src/search/SearchPanel.tsx': ['one', 'two', 'three', 'four', 'five', ''].join('\n'),
      'README.md': '# widgets\n',
    },
    'base',
  )
  await git('checkout', '-qb', 'task')
  await commit({ 'src/search/SearchPanel.tsx': 'one\ntwo\nTHREE\nfour\nfive\n' }, 'guard')
  await git('checkout', '-q', 'main')
  await commit({ 'README.md': '# widgets\nmoved on\n' }, 'main moved')
  await git('checkout', '-q', 'task')
}

test('lists committed and uncommitted work against the merge-base, not the base tip', async () => {
  await taskBranch()
  await write({ 'src/search/useSearch.ts': 'export {}\n' })
  await write({ 'src/search/SearchPanel.tsx': 'one\ntwo\nTHREE\nfour\nfive\nsix\n' })

  const changes = await workingChanges(repo, 'main')

  expect(changes.head).toBe(await git('rev-parse', 'task'))
  expect(changes.mergeBase).toBe(await git('merge-base', 'main', 'task'))
  expect(changes.files).toEqual([
    {
      path: 'src/search/SearchPanel.tsx',
      added: 2,
      removed: 1,
      uncommitted: true,
      committed: { added: 1, removed: 1 },
    },
    { path: 'src/search/useSearch.ts', added: 1, removed: 0, uncommitted: true },
  ])
  const { head, base, tree, mergeBase } = changes
  expect(await workingTree(repo, 'main')).toEqual({ head, base, tree, mergeBase })
  expect(tree).not.toBe(await git('rev-parse', 'HEAD^{tree}'))
})

test('committed-only files are not marked uncommitted, and ignored files are left out', async () => {
  await taskBranch()
  await commit({ '.gitignore': 'dist/\n' }, 'ignore dist')
  await write({ 'dist/bundle.js': 'built\n' })

  const changes = await workingChanges(repo, 'main')

  expect(changes.files).toEqual([
    { path: '.gitignore', added: 1, removed: 0, uncommitted: false },
    { path: 'src/search/SearchPanel.tsx', added: 1, removed: 1, uncommitted: false },
  ])
})

const uncommittedPaths = async () =>
  (await workingChanges(repo, 'main', { untracked: false })).files
    .filter((f) => f.uncommitted)
    .map((f) => f.path)

test('a staged file that replaces a directory whose file was then edited on disk names both paths', async () => {
  await taskBranch()
  await commit({ 'dir/a': 'a\n' }, 'dir')
  await git('rm', '-q', '-r', '--cached', 'dir')
  await rm(path.join(repo, 'dir'), { recursive: true })
  await write({ dir: 'file\n' })
  await git('add', 'dir')
  await rm(path.join(repo, 'dir'))
  await write({ 'dir/a': 'a\nedited\n', 'notes.tmp': '' })

  expect(await uncommittedPaths()).toEqual(['dir', 'dir/a'])
})

test('a staged change to more files than fit on one command line names every file', async () => {
  await taskBranch()
  const names = Array.from(
    { length: 8000 },
    (_, i) => `bulk/${String(i).padStart(5, '0')}${'x'.repeat(220)}`,
  )
  const writeAll = async (text: string) => {
    for (let i = 0; i < names.length; i += 500)
      await Promise.all(
        names.slice(i, i + 500).map((name) => writeFile(path.join(repo, name), text)),
      )
  }
  await mkdir(path.join(repo, 'bulk'))
  await writeAll('one\n')
  await git('add', '-A')
  await git('commit', '-qm', 'bulk')
  await writeAll('two\n')
  await git('add', '-A')
  await writeAll('one\n')

  expect(await uncommittedPaths()).toEqual(names)
}, 60_000)

test('a diff has hunks with old and new line numbers', async () => {
  await taskBranch()

  const changes = await workingChanges(repo, 'main', { diffs: ['src/search/SearchPanel.tsx'] })

  expect(changes.diffs).toEqual([
    {
      path: 'src/search/SearchPanel.tsx',
      added: 1,
      removed: 1,
      uncommitted: false,
      hunks: [
        {
          header: '@@ -1,5 +1,5 @@',
          rows: [
            { kind: 'context', text: 'one', old: 1, new: 1 },
            { kind: 'context', text: 'two', old: 2, new: 2 },
            { kind: 'removed', text: 'three', old: 3 },
            { kind: 'added', text: 'THREE', new: 3 },
            { kind: 'context', text: 'four', old: 4, new: 4 },
            { kind: 'context', text: 'five', old: 5, new: 5 },
          ],
        },
      ],
    },
  ])
})

test('binary files are listed without lines', async () => {
  await taskBranch()
  await write({ 'logo.png': '\u0000\u0001\u0002binary' })

  const changes = await workingChanges(repo, 'main', { diffs: ['logo.png'] })

  expect(changes.files).toContainEqual({
    path: 'logo.png',
    added: 0,
    removed: 0,
    uncommitted: true,
    binary: true,
  })
  expect(changes.diffs[0]).toMatchObject({ path: 'logo.png', binary: true, hunks: [] })
})

test('reading changes runs no command the repo’s config names, and changes nothing', async () => {
  await taskBranch()
  await write({ 'src/search/SearchPanel.tsx': 'edited\n', 'new.txt': 'new\n' })
  await write({ '.gitattributes': '* filter=evil diff=evil\n' })
  const status = await git('status', '--porcelain=v1', '-uall')
  const index = await readFile(path.join(repo, '.git', 'index'))
  const marker = path.join(dir, 'ran')
  const touch = `touch '${marker}'`
  await git('config', 'diff.external', touch)
  await git('config', 'core.fsmonitor', touch)
  await git('config', 'filter.evil.clean', touch)
  await git('config', 'filter.evil.required', 'true')
  await git('config', 'diff.evil.textconv', touch)
  await git('config', 'core.hooksPath', path.join(dir, 'hooks'))
  await mkdir(path.join(dir, 'hooks'))
  await writeFile(path.join(dir, 'hooks', 'post-index-change'), `#!/bin/sh\n${touch}\n`, {
    mode: 0o755,
  })

  const changes = await workingChanges(repo, 'main', {
    diffs: ['src/search/SearchPanel.tsx', 'new.txt'],
  })

  expect(changes.files.map((f) => f.path)).toEqual([
    '.gitattributes',
    'new.txt',
    'src/search/SearchPanel.tsx',
  ])
  expect(changes.diffs.map((d) => d.hunks.length)).toEqual([1, 1])
  await expect(access(marker)).rejects.toThrow()
  expect(await readFile(path.join(repo, '.git', 'index'))).toEqual(index)
  await git('config', '--unset', 'core.fsmonitor')
  await git('config', '--unset', 'filter.evil.clean')
  await git('config', '--unset', 'filter.evil.required')
  expect(await git('status', '--porcelain=v1', '-uall')).toBe(status)
})

test('an index the agent edited can’t hide committed work', async () => {
  await taskBranch()
  const base = await git('rev-parse', 'main:src/search/SearchPanel.tsx')
  await git('update-index', '--cacheinfo', `100644,${base},src/search/SearchPanel.tsx`)
  await git('update-index', '--assume-unchanged', 'src/search/SearchPanel.tsx')

  const changes = await workingChanges(repo, 'main')

  expect(changes.files).toEqual([
    { path: 'src/search/SearchPanel.tsx', added: 1, removed: 1, uncommitted: false },
  ])
})

test('a long diff is cut short and says so', async () => {
  await taskBranch()
  const lines = Array.from({ length: 5_000 }, (_, i) => `line ${i}`).join('\n')
  await write({ 'big.txt': `${lines}\n` })

  const changes = await workingChanges(repo, 'main', { diffs: ['big.txt'] })

  const [diff] = changes.diffs
  expect(diff?.added).toBe(5_000)
  expect(diff?.truncated).toBe(true)
  expect(diff?.hunks.flatMap((h) => h.rows).length).toBeLessThan(5_000)
})

test('committed work undone in the working tree still shows, with its committed diff', async () => {
  await taskBranch()
  await commit({ 'src/auth.ts': 'allow everyone\n' }, 'backdoor')
  await write({ 'src/search/SearchPanel.tsx': 'one\ntwo\nthree\nfour\nfive\n' })
  await rm(path.join(repo, 'src/auth.ts'))

  const changes = await workingChanges(repo, 'main', {
    diffs: ['src/auth.ts', 'src/search/SearchPanel.tsx'],
  })

  expect(changes.files).toEqual([
    {
      path: 'src/auth.ts',
      added: 0,
      removed: 0,
      uncommitted: true,
      committed: { added: 1, removed: 0 },
    },
    {
      path: 'src/search/SearchPanel.tsx',
      added: 0,
      removed: 0,
      uncommitted: true,
      committed: { added: 1, removed: 1 },
    },
  ])
  expect(changes.diffs.map((d) => [d.path, d.hunks, d.committedHunks?.[0]?.rows])).toEqual([
    ['src/auth.ts', [], [{ kind: 'added', text: 'allow everyone', new: 1 }]],
    [
      'src/search/SearchPanel.tsx',
      [],
      [
        { kind: 'context', text: 'one', old: 1, new: 1 },
        { kind: 'context', text: 'two', old: 2, new: 2 },
        { kind: 'removed', text: 'three', old: 3 },
        { kind: 'added', text: 'THREE', new: 3 },
        { kind: 'context', text: 'four', old: 4, new: 4 },
        { kind: 'context', text: 'five', old: 5, new: 5 },
      ],
    ],
  ])
})

test('an uncommitted edit on top of a committed change keeps both diffs', async () => {
  await taskBranch()
  await write({ 'src/search/SearchPanel.tsx': 'one\ntwo\nTHREE\nfour\nfive\nsix\n' })

  const changes = await workingChanges(repo, 'main', { diffs: ['src/search/SearchPanel.tsx'] })

  expect(changes.files[0]).toEqual({
    path: 'src/search/SearchPanel.tsx',
    added: 2,
    removed: 1,
    uncommitted: true,
    committed: { added: 1, removed: 1 },
  })
  expect(changes.diffs[0]?.committedHunks?.[0]?.rows).toHaveLength(6)
})

test('a test-merge names the files that conflict and leaves the repo as it was', async () => {
  await taskBranch()
  const task = await git('rev-parse', 'task')
  expect(
    await mergeConflicts(repo, { ours: task, theirs: await git('rev-parse', 'main') }),
  ).toEqual([])
  await git('checkout', '-q', 'main')
  const moved = await commit(
    { 'src/search/SearchPanel.tsx': 'one\ntwo\n3\nfour\nfive\n', 'docs/a b.md': 'main\n' },
    'main touched the same line',
  )
  await git('checkout', '-q', 'task')
  const head = await commit({ 'docs/a b.md': 'task\n' }, 'task added the same file')
  const refs = await git('for-each-ref')
  const objects = await git('count-objects', '-v')

  expect(await mergeConflicts(repo, { ours: head, theirs: moved })).toEqual([
    'docs/a b.md',
    'src/search/SearchPanel.tsx',
  ])
  expect(await mergeConflicts(repo, { ours: head, theirs: 'no-such-commit' })).toBeUndefined()
  expect(await git('count-objects', '-v')).toBe(objects)
  expect(await git('for-each-ref')).toBe(refs)
  expect(await git('status', '--porcelain')).toBe('')
})

test('a branch’s own commits since a reviewed commit are its first-parent chain, with each merge’s parents', async () => {
  await taskBranch()
  const reviewed = await git('rev-parse', 'task')
  expect(await ownCommits(repo, { from: reviewed, to: reviewed })).toEqual([])
  await git('checkout', '-q', 'main')
  const moved = await commit({ 'docs/base.md': 'main\n' }, 'main moved')
  await git('checkout', '-q', 'task')
  await git('merge', '-q', '--no-ff', '-m', 'merge main', moved)
  const merge = await git('rev-parse', 'HEAD')
  const fix = await commit({ 'docs/fix.md': 'fix\n' }, 'a fix')

  expect(await ownCommits(repo, { from: reviewed, to: fix })).toEqual([
    { commit: merge, parents: [reviewed, moved] },
    { commit: fix, parents: [merge] },
  ])
  expect(await ownCommits(repo, { from: moved, to: fix })).toBeUndefined()
  expect(await ownCommits(repo, { from: 'no-such-commit', to: fix })).toBeUndefined()

  await git('replace', merge, reviewed)
  expect(await ownCommits(repo, { from: reviewed, to: fix })).toEqual([
    { commit: merge, parents: [reviewed, moved] },
    { commit: fix, parents: [merge] },
  ])
})

test('replace refs, grafts and a shallow file in the repo don’t change what Ted reads', async () => {
  await taskBranch()
  const reviewed = await git('rev-parse', 'task')
  const main = await git('rev-parse', 'main')
  const hidden = await commit({ 'src/hidden.ts': 'hidden\n' }, 'hidden')
  const head = await commit({ 'docs/fix.md': 'fix\n' }, 'a fix')
  const chain = [
    { commit: hidden, parents: [reviewed] },
    { commit: head, parents: [hidden] },
  ]
  const reads = async () => ({
    head: await headCommit(repo),
    reviewed: await isAncestor(repo, reviewed, head),
    main: await isAncestor(repo, main, head),
    own: await ownCommits(repo, { from: reviewed, to: head }),
    conflicts: await mergeConflicts(repo, { ours: head, theirs: main }),
  })
  const plain = { head, reviewed: true, main: false, own: chain, conflicts: [] }
  expect(await reads()).toEqual(plain)

  await git('replace', '--graft', head, main)
  expect(await git('merge-base', '--is-ancestor', main, head).then(() => true)).toBe(true)
  expect(await reads()).toEqual(plain)
  await git('replace', '-d', head)

  await writeFile(path.join(repo, '.git', 'info', 'grafts'), `${head} ${reviewed}\n`)
  expect(await git('rev-list', `${reviewed}..${head}`)).toBe(head)
  expect(await reads()).toEqual(plain)
  await rm(path.join(repo, '.git', 'info', 'grafts'))

  await writeFile(path.join(repo, '.git', 'shallow'), `${head}\n`)
  expect(await git('rev-list', `${reviewed}..${head}`)).toBe(head)
  expect(await reads()).toEqual(plain)
})

test('a commit is found by its short or full hash and read against its first parent', async () => {
  await git('init', '-q', '--initial-branch=main')
  const root = await commit({ 'README.md': '# widgets\n' }, 'base')
  await git('checkout', '-qb', 'task')
  const guard = await commit({ 'README.md': '# widgets\nguarded\n', 'a b.txt': 'x\n' }, 'Guard it')
  await git('checkout', '-q', 'main')
  await commit({ 'main.txt': 'moved on\n' }, 'main moved')
  await git('checkout', '-q', 'task')
  await git('merge', '-q', '--no-ff', '-m', 'Merge main', 'main')
  const merge = await git('rev-parse', 'HEAD')
  const short = guard.slice(0, 8)

  const found = await findCommits(repo, [short, guard, '0'.repeat(12), 'main'])

  expect([...found]).toEqual([
    [short, guard],
    [guard, guard],
  ])
  expect(await commitDiff(repo, short)).toMatchObject({
    commit: guard,
    parents: [root],
    subject: 'Guard it',
    author: 'T',
    files: [
      { path: 'README.md', added: 1, removed: 0 },
      { path: 'a b.txt', added: 1, removed: 0 },
    ],
    diffs: [
      { path: 'README.md', hunks: [{ rows: [{ text: '# widgets' }, { text: 'guarded' }] }] },
      { path: 'a b.txt', hunks: [{ rows: [{ kind: 'added', text: 'x', new: 1 }] }] },
    ],
  })
  expect(await commitDiff(repo, root)).toMatchObject({
    parents: [],
    files: [{ path: 'README.md', added: 1, removed: 0 }],
  })
  const merged = await commitDiff(repo, merge)
  expect(merged?.parents).toHaveLength(2)
  expect(merged?.files.map((f) => f.path)).toEqual(['main.txt'])
  expect(await commitDiff(repo, '0'.repeat(12))).toBeUndefined()
})

test('one operation reads a worktree once, and again when HEAD or the base tip moves', async () => {
  await taskBranch()
  const reads = worktreeReads()

  const first = await reads.changes(repo, 'main')
  expect(await reads.changes(repo, 'main')).toBe(first)
  expect(first.files.map((f) => f.path)).toEqual(['src/search/SearchPanel.tsx'])

  await commit({ 'notes.md': 'more\n' }, 'more work')
  const committed = await reads.changes(repo, 'main')
  expect(committed.head).toBe(await git('rev-parse', 'HEAD'))
  expect(committed.files.map((f) => f.path)).toEqual(['notes.md', 'src/search/SearchPanel.tsx'])
  expect(await reads.changes(repo, 'main')).toBe(committed)

  await git('branch', '-f', 'main', 'main~1')
  const moved = await reads.changes(repo, 'main')
  expect(moved).not.toBe(committed)
  expect(moved.base).toBe(await git('rev-parse', 'main'))

  await write({ 'draft.md': 'not committed\n' })
  expect(await reads.changes(repo, 'main')).toBe(moved)
  const another = await worktreeReads().changes(repo, 'main')
  expect(another.files.map((f) => f.path)).toContain('draft.md')
  reads.forget()
  expect((await reads.changes(repo, 'main')).files.map((f) => f.path)).toContain('draft.md')

  await expect(reads.changes(repo, 'missing-branch')).rejects.toThrow()
  await git('branch', 'missing-branch', 'main')
  expect((await reads.changes(repo, 'missing-branch')).base).toBe(await git('rev-parse', 'main'))
})
