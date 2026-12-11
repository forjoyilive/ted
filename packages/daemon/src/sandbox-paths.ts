import { realpath } from 'node:fs/promises'
import path from 'node:path'

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export async function real(file: string): Promise<string> {
  return realpath(file).catch(() => path.resolve(file))
}

// Seatbelt matches these paths without regard to case.
export function overlaps(a: string, b: string): boolean {
  const within = (folder: string, file: string) => {
    const relative = path.relative(folder.toLowerCase(), file.toLowerCase())
    return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..'
  }
  return within(a, b) || within(b, a)
}

export function inside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}
