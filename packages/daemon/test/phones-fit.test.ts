import { phoneReplyBodyMax } from '@ted/protocol'
import type { Json } from '@ted/protocol/parse'
import { expect, test } from 'vitest'
import { fillPage, fitLabels } from '../src/phones/fit.ts'

const page = { empty: { entries: [] } }

function bytes(value: Json): number {
  return Buffer.byteLength(JSON.stringify(value))
}

test('keeps all rows in order when they fit', () => {
  const rows = ['a', 'b', 'c']
  expect(fillPage(rows, page)).toEqual({ rows, more: false })
  expect(fillPage([], page)).toEqual({ rows: [], more: false })
})

test('counts commas, escaped text and UTF-8 bytes at the exact limit', () => {
  const first = '☀️"'
  const last = 'x'.repeat(phoneReplyBodyMax - bytes({ entries: [first, ''] }))
  const rows = [first, last]
  expect(fillPage(rows, page)).toEqual({ rows, more: false })
  expect(fillPage([first, `${last}x`, 'a'], page)).toEqual({ rows: [first], more: true })
})

test('only shortens the first row and checks the result still fits', () => {
  const huge = 'x'.repeat(phoneReplyBodyMax)
  const rows = [huge, huge]
  expect(fillPage(rows, page)).toEqual({ rows: [], more: true })
  expect(fillPage(rows, page, (row) => ({ row }))).toEqual({ rows: [], more: true })
  const result = fillPage(rows, page, (text, room) => ({
    row: text.slice(0, room - 2),
  }))
  expect(result.more).toBe(true)
  expect(bytes({ entries: result.rows })).toBe(phoneReplyBodyMax)
  expect(fillPage(['a', huge], page, () => ({ row: 'b' }))).toEqual({ rows: ['a'], more: true })
})

test('stops at a shortened conversation entry without reading the next comment', () => {
  const huge = 'x'.repeat(phoneReplyBodyMax)
  function* candidates() {
    yield huge
    throw new Error('Read past the shortened entry')
  }
  expect(fillPage(candidates(), page, () => ({ row: 'a', stop: { more: true } }))).toEqual({
    rows: ['a'],
    more: true,
  })
  expect(fillPage([huge], page, () => ({ row: 'a', stop: { more: false } }))).toEqual({
    rows: ['a'],
    more: false,
  })
})

test('replaces the cursor cost for each candidate and releases it on the last row', () => {
  const rows = ['a', 'b', 'x'.repeat(phoneReplyBodyMax - bytes({ entries: ['a', 'b', ''] }))]
  const result = fillPage(rows, {
    emptyAt: (row, index) => (index === 2 ? { entries: [] } : { entries: [], cursor: row }),
  })
  expect(result).toEqual({ rows, more: false })
  const first = 'x'.repeat(phoneReplyBodyMax - bytes({ entries: [''], cursor: 'a' }) - 8)
  const limited = fillPage([first, 'b', 'c'], {
    emptyAt: (_, index) => ({ entries: [], cursor: index === 1 ? 'longer-cursor' : 'a' }),
  })
  expect(limited).toEqual({ rows: [first], more: true })
})

test('shortens every label before dropping rows at half the reply limit', () => {
  const rows = Array.from({ length: 200 }, (_, id) => ({
    key: String(id),
    count: 1,
    label: 'x'.repeat(110),
  }))
  const shorten = (row: (typeof rows)[number], max: number) => ({
    ...row,
    label: row.label.slice(0, max),
  })
  const bare = (row: (typeof rows)[number]) => shorten(row, 0)
  expect(fitLabels(rows, shorten, bare)).toEqual(rows.map((row) => shorten(row, 50)))
  const many = Array.from({ length: 2000 }, (_, id) => ({ key: String(id), count: 1, label: 'a' }))
  const fitted = fitLabels(many, shorten, bare)
  expect(fitted).toEqual(many.slice(0, fitted.length).map(bare))
  expect(bytes(fitted)).toBeLessThanOrEqual(phoneReplyBodyMax / 2)
  expect(bytes([...fitted, { key: String(fitted.length), count: 1, label: '' }])).toBeGreaterThan(
    phoneReplyBodyMax / 2,
  )
})
