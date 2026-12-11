import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { isObject, isString, parseJson } from '@ted/protocol/parse'

function plainFolder(folder: string): void {
  try {
    mkdirSync(folder, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (!lstatSync(folder).isDirectory() || lstatSync(folder).isSymbolicLink()) {
    throw new Error('Codex storage must be a plain folder')
  }
}

function plainFile(file: string): boolean {
  try {
    return lstatSync(file).isFile() && !lstatSync(file).isSymbolicLink()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}

export function codexHome(home: string): string {
  const folder = path.resolve(home, 'codex')
  plainFolder(folder)
  return folder
}

function sessionFile(home: string, id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid Codex session ID')
  return path.join(home, 'ted-sessions', id)
}

export function isolatedCodexSession(home: string, id: string, runDir: string): boolean {
  plainFolder(path.join(home, 'ted-sessions'))
  const marker = path.join(runDir, 'codex-home')
  return (
    (plainFile(marker) && readFileSync(marker, 'utf8') === 'isolated\n') ||
    plainFile(sessionFile(home, id))
  )
}

export function rememberCodexSession(home: string, id: string): void {
  plainFolder(home)
  plainFolder(path.join(home, 'ted-sessions'))
  const file = sessionFile(home, id)
  try {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !plainFile(file)) throw error
  }
}

export function codexSignInStamp(home: string): string | undefined {
  const file = path.join(home, 'auth.json')
  if (!plainFile(file)) return undefined
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  const auth = parseJson(text)
  const tokens = isObject(auth) ? auth.tokens : undefined
  const refresh = isObject(tokens) && isString(tokens.refresh_token) ? tokens.refresh_token : text
  return createHash('sha256').update(refresh).digest('hex')
}

export function codexSignInChangedAt(home: string): number | undefined {
  try {
    return statSync(path.join(home, 'auth.json'), { throwIfNoEntry: false })?.mtimeMs
  } catch {
    return undefined
  }
}
