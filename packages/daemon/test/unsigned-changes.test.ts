import { expect, test } from 'vitest'
import { listedPullRequests } from '../src/tasks/pull-requests.ts'
import { lostFindings, unsignedChangesText } from '../src/tasks/unsigned-changes.ts'

test('the findings list at most 20 commits and files, fenced as data, then say how many more', () => {
  const commits = Array.from({ length: 23 }, (_, i) => `abc${i} commit ${i}`)
  const text = lostFindings('acme/widgets', {
    signedOff: '0123456789abcdef',
    commits,
    files: ['work.txt'],
  })

  expect(text).toContain('acme/widgets changed after the human signed it off')
  expect(text).toContain('Commits after the signed-off 01234567:')
  expect(text).toContain('- abc19 commit 19')
  expect(text).not.toContain('abc20 commit 20')
  expect(text).toContain('and 3 more')
  expect(text).toContain('Tracked files with uncommitted changes:')
  expect(text).toContain('- work.txt')
  expect(text.match(/<<<COMMITS [0-9a-f-]+>>>/g)).toHaveLength(3)
})

test('with nothing to list, the findings say why there is nothing', () => {
  expect(unsignedChangesText({ signedOff: undefined, commits: [], files: [] })).toBe(
    'Ted has no record of the commit the sign-off was asked for.',
  )
  expect(unsignedChangesText({ signedOff: 'feedface00', commits: [], files: [] })).toContain(
    'Ted found no commits after the signed-off feedface',
  )
})

test('a credential in a long entry is redacted before the entry is cut to length', () => {
  const subject = `abc1234 ${'x'.repeat(260)} https://bob:${'p'.repeat(30)}@example.com/r.git`
  const text = unsignedChangesText({ signedOff: '0123456789', commits: [subject], files: [] })

  expect(text).not.toContain('pppppppppp')
  expect(text).toContain('https://[redacted]@')
})

test('listed pull requests keep only same-repository entries with a number, a URL and a head commit', () => {
  const pr = { number: 7, url: 'https://github.com/a/b/pull/7', headRefOid: 'abc' }
  const fork = { number: 9, url: 'https://github.com/a/b/pull/9', headRefOid: 'abc' }
  expect(
    listedPullRequests([
      { ...fork, isCrossRepository: true },
      { ...pr, isCrossRepository: false },
    ]),
  ).toEqual([{ number: 7, url: 'https://github.com/a/b/pull/7', head: 'abc' }])
  expect(listedPullRequests([pr])).toEqual([])
  expect(listedPullRequests([])).toEqual([])
  expect(listedPullRequests(undefined)).toEqual([])
})
