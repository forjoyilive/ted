import {
  type PhoneChatFactory,
  type PhoneCommentEntry,
  type PhoneReplyBody,
  type PhoneTaskSection,
  phoneCursorMax,
  phoneReplyBodyMax,
} from '@ted/protocol'

export const cursorRoom = 'x'.repeat(phoneCursorMax)

type ListItems<Body> = Body extends PhoneReplyBody
  ? Extract<Body[keyof Body], readonly object[]>[number]
  : never
type PageRow = ListItems<PhoneReplyBody> | string
type PageBody = PhoneReplyBody | readonly PageRow[]
type Measured = PageBody | PageRow | (Omit<PhoneCommentEntry, 'chatItem'> & { chatItem: null })

export interface Fitted {
  text: string
  cut: boolean
}

export function cutChars(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

export function jsonBytes(value: Measured): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

type PageSize<T> = { empty: PageBody } | { emptyAt: (row: T, index: number) => PageBody }
type ShrinkFirst<T> = (row: T, room: number) => { row: T; stop?: boolean }

export function* pageRows<T, R extends PageRow>(
  source: Iterable<T>,
  project: (item: T) => R,
): Generator<R> {
  for (const item of source) yield project(item)
}

export function fillPage<T extends PageRow>(
  source: Iterable<T>,
  around: PageSize<T>,
  shrinkFirst?: ShrinkFirst<T>,
) {
  return fitRows(source, around, phoneReplyBodyMax, shrinkFirst)
}

function fitRows<T extends PageRow>(
  source: Iterable<T>,
  around: PageSize<T>,
  limit: number,
  shrinkFirst?: ShrinkFirst<T>,
) {
  const rows: T[] = []
  const overhead = 'empty' in around ? jsonBytes(around.empty) : 0
  let used = 0
  let stop = false
  for (const row of source) {
    if (stop) return { rows, more: true }
    const base = 'emptyAt' in around ? jsonBytes(around.emptyAt(row, rows.length)) : overhead
    const comma = rows.length > 0 ? 1 : 0
    const room = limit - base - used - comma
    const size = jsonBytes(row)
    if (size <= room) {
      rows.push(row)
      used += comma + size
      continue
    }
    if (rows.length > 0 || !shrinkFirst || room <= 0) return { rows, more: true }
    const fitted = shrinkFirst(row, room)
    const bytes = jsonBytes(fitted.row)
    if (bytes > room) return { rows, more: true }
    rows.push(fitted.row)
    used = bytes
    stop = fitted.stop ?? false
  }
  return { rows, more: false }
}

export function fitLabels<T extends PhoneTaskSection | PhoneChatFactory>(
  rows: readonly T[],
  shorten: (row: T, max: number) => T,
  bare: (row: T) => T,
): T[] {
  const room = phoneReplyBodyMax / 2
  if (jsonBytes(rows) <= room) return [...rows]
  for (const max of [100, 50, 20, 0]) {
    const cut = rows.map((row) => shorten(row, max))
    if (jsonBytes(cut) <= room) return cut
  }
  return fitRows(rows.map(bare), { empty: [] }, room).rows
}

export function textBytes(text: string): number {
  return jsonBytes(text) - 2
}

export function fitImagePrefix<T extends Measured>(
  total: number,
  room: number,
  withPrefix: (count: number) => T,
): T {
  const full = withPrefix(total)
  if (jsonBytes(full) <= room) return full
  let low = 0
  let high = total
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (jsonBytes(withPrefix(middle)) <= room) low = middle
    else high = middle
  }
  return withPrefix(low)
}

export function fitText(text: string, room: number): Fitted {
  if (textBytes(text) <= room) return { text, cut: false }
  const chars = [...text]
  let low = 0
  let high = chars.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (textBytes(chars.slice(0, middle).join('')) <= room) low = middle
    else high = middle - 1
  }
  return { text: chars.slice(0, low).join(''), cut: true }
}
