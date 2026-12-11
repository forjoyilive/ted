import path from 'node:path'
import type { Banners } from '../banners.ts'
import { freshFolder, makeCopy, type OwnerFiles } from '../code-copy.ts'
import { redactSecrets } from '../redact.ts'
import type { StoredFactory, TedStore } from '../store/index.ts'
import type { PlanCheckout } from '../store/plans.ts'
import type { FactoryRepoEntry } from '../tasks/repos.ts'

export interface CheckoutDeps {
  files: OwnerFiles
  banners: Banners
  reposDir: string
  store: Pick<TedStore, 'localFolder'>
}

export async function checkOut(
  deps: CheckoutDeps,
  folder: string,
  factory: StoredFactory,
  entries: readonly FactoryRepoEntry[],
  branch: 'base' | 'default' = 'base',
): Promise<PlanCheckout[]> {
  await freshFolder(path.dirname(folder), path.basename(folder))
  try {
    const made = await makeCopy(deps, {
      folder,
      factory,
      entries,
      branch,
      clone: { ensure: deps.banners },
      fetch: 'all',
      copyFiles: 'required',
    })
    return made.map(({ clone, worktree }) => ({ clone, worktree }))
  } catch (error) {
    await discard(deps.files, [], folder)
    throw error
  }
}

export function chatSandboxName(chatId: string): string {
  return `chat-${chatId}`
}

export function chatSandboxRoot(home: string): string {
  return path.join(home, 'sandbox')
}

export async function discard(
  files: OwnerFiles,
  checkout: readonly PlanCheckout[],
  folder: string,
): Promise<void> {
  await files
    .remove({ kind: 'chat', folder }, checkout)
    .catch((error) => console.error(redactSecrets(String(error))))
}
