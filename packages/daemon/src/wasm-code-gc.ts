import { setFlagsFromString } from 'node:v8'

// Node 24's V8 13.6 can free a wasm-to-JS wrapper another thread still uses and abort with
// SIGTRAP (nodejs/node#66366). Wasm code GC must be off before any wasm code is freed.
// Remove once Node 24 ships the fix (nodejs/node#66376) or Ted moves past Node 24.
export function wasmCodeGcOff(v8Version: string = process.versions.v8): boolean {
  if (!v8Version.startsWith('13.6.')) return false
  setFlagsFromString('--no-wasm-code-gc')
  return true
}

wasmCodeGcOff()
