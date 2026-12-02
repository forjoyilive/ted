import type { CiSignal, TaskRepo } from '@ted/protocol'
import {
  isArray,
  isInteger,
  isObject,
  isString,
  type Json,
  parseJson,
  type Untyped,
} from '@ted/protocol/parse'
import * as git from '../git.ts'
import type { Gh } from '../github/gh.ts'
import { redactSecrets } from '../redact.ts'
import type { TedStore } from '../store/index.ts'
import { runsOnChanges } from './workflow-triggers.ts'

export interface PullRequestTarget {
  name: string
  repo: string
  branch: string
  worktree: string
  base: string
  url: string
}

export interface PublishTarget extends PullRequestTarget {
  commit: string
}

export interface PullRequestTask {
  id: string
  displayId: string
  title: string
  goal?: string
  sourceUrl?: string
  fixes?: string
  issue?: () => IssueRef | undefined
}

export interface IssueRef {
  ref: string
  several: boolean
}

export interface PullRequests {
  publish(task: PullRequestTask, targets: PublishTarget[]): Promise<void>
  close(taskId: string): Promise<void>
  reopen(taskId: string): Promise<void>
  retitle(taskId: string, title: string): Promise<void>
}

export function createPullRequests(options: { store: TedStore; gh: Gh }): PullRequests {
  const { store, gh } = options
  const repoOf = (taskId: string, name: string): TaskRepo | undefined =>
    store.getTask(taskId)?.repos.find((r) => r.name === name)

  const isOpen = (repo: TaskRepo | undefined) =>
    repo?.pullRequest !== undefined && repo.pullRequest.state !== 'closed'

  async function pushOne(task: PullRequestTask, target: PublishTarget): Promise<boolean> {
    if (repoOf(task.id, target.name)?.pullRequest?.state === 'merged') return false
    try {
      const head = target.commit
      const merged = (await listPullRequests(target, 'merged', head).catch(() => [])).find(
        (pr) => pr.head === head,
      )
      if (merged) {
        const ci = await detectCi({ gh, ...target, commit: head })
        store.branchPushed(task.id, target.name, { commit: head, ...ci })
        store.pullRequestOpened(task.id, target.name, {
          number: merged.number,
          url: merged.url,
          base: target.base,
        })
        store.pullRequestMarkedReady(task.id, target.name)
        return false
      }
      const ahead = await git.commitsAhead(target.worktree, `origin/${target.base}`, head)
      if (ahead === 0) return false
      const recorded = repoOf(task.id, target.name)?.pushed?.commit
      const commit = await git
        .pushBranch(target.worktree, target.branch, {
          url: target.url,
          commit: head,
          ...(recorded !== undefined && { expected: recorded }),
        })
        .catch((error: unknown) => {
          if (recorded === undefined) throw error
          return pushPastRecord(task, target, { head, recorded }, error)
        })
      const ci = await detectCi({ gh, ...target, commit })
      store.branchPushed(task.id, target.name, { commit, ...ci })
      if (isOpen(repoOf(task.id, target.name))) return false
      const { created, ...opened } = await openPullRequest(task, { ...target, commit })
      store.pullRequestOpened(task.id, target.name, { ...opened, base: target.base })
      if (created) store.pullRequestMarkedReady(task.id, target.name)
      return true
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error))
      console.error(`couldn’t push ${task.displayId}’s ${target.name}: ${message}`)
      store.branchPushFailed(task.id, target.name, message)
      return false
    }
  }

  async function pushPastRecord(
    task: PullRequestTask,
    target: PullRequestTarget,
    { head, recorded }: { head: string; recorded: string },
    refused: unknown,
  ): Promise<string> {
    const remote = await git
      .fetchBranch(target.worktree, { url: target.url, branch: target.branch, haves: [recorded] })
      .catch(() => undefined)
    if (remote === undefined || remote === recorded) throw refused
    if (!(await git.isAncestor(target.worktree, remote, head))) {
      throw new git.GitError(
        `git push refused: the ${target.branch} branch on GitHub is at ${remote.slice(0, 8)}, which the commit being pushed (${head.slice(0, 8)}) does not include. Ted last recorded a push of ${recorded.slice(0, 8)} and won’t overwrite commits it didn’t push.`,
      )
    }
    store.pushRecordReconciled(task.id, target.name, { recorded, remote })
    if (remote === head) return head
    return git.pushBranch(target.worktree, target.branch, {
      url: target.url,
      expected: remote,
      commit: head,
    })
  }

  async function openPullRequest(
    task: PullRequestTask,
    target: PublishTarget,
  ): Promise<{ number: number; url: string; created: boolean }> {
    const body = pullRequestBody(task, [])
    try {
      const out = await gh.run(
        [
          'pr',
          'create',
          '--repo',
          target.repo,
          '--head',
          target.branch,
          '--base',
          target.base,
          '--title',
          task.title,
          '--body-file',
          '-',
        ],
        { input: body },
      )
      const found = parsePullRequestUrl(out)
      if (found) return { ...found, created: true }
      throw new Error(`gh pr create printed no pull request URL`)
    } catch (error) {
      const [existing] = await listPullRequests(target, 'open').catch(() => [])
      if (!existing) throw error
      if (existing.head !== target.commit) {
        throw new Error(
          `${target.repo}#${existing.number} is already open for ${target.branch} at ${existing.head.slice(0, 8)}, not at the signed-off ${target.commit.slice(0, 8)}, so Ted didn’t adopt it`,
        )
      }
      return { number: existing.number, url: existing.url, created: false }
    }
  }

  async function listPullRequests(
    target: PullRequestTarget,
    state: 'open' | 'merged',
    commit?: string,
  ) {
    const out = await gh.run([
      'pr',
      'list',
      '--repo',
      target.repo,
      '--head',
      target.branch,
      '--base',
      target.base,
      '--state',
      state,
      ...(commit === undefined ? [] : ['--search', commit]),
      '--json',
      'number,url,headRefOid,isCrossRepository',
      '--limit',
      '20',
    ])
    return listedPullRequests(parseJson(out))
  }

  async function linkAll(task: PullRequestTask, targets: PullRequestTarget[]): Promise<void> {
    const open = targets.flatMap((target) => {
      const pr = repoOf(task.id, target.name)?.pullRequest
      return pr && pr.state !== 'closed' && pr.state !== 'merged'
        ? [{ target, number: pr.number }]
        : []
    })
    if (open.length < 2) return
    for (const { target, number } of open) {
      const others = open.flatMap((o) =>
        o.target.name === target.name ? [] : [`${o.target.repo}#${o.number}`],
      )
      await gh
        .run(['pr', 'edit', String(number), '--repo', target.repo, '--body-file', '-'], {
          input: pullRequestBody(task, others),
        })
        .catch((error: unknown) =>
          console.error(
            `couldn’t link ${task.displayId}’s pull requests:`,
            redactSecrets(error instanceof Error ? error.message : String(error)),
          ),
        )
    }
  }

  return {
    async publish(task, targets) {
      let opened = false
      for (const target of targets) {
        if (await pushOne(task, target)) opened = true
        const repo = repoOf(task.id, target.name)
        const pr = repo?.pullRequest
        if (pr?.state !== 'draft' || repo?.pushFailed) continue
        try {
          await gh.run(['pr', 'ready', String(pr.number), '--repo', target.repo])
          store.pullRequestMarkedReady(task.id, target.name)
        } catch (error) {
          const message = redactSecrets(error instanceof Error ? error.message : String(error))
          console.error(`couldn’t mark ${task.displayId}’s pull request ready: ${message}`)
          store.branchPushFailed(task.id, target.name, message)
        }
      }
      if (opened) await linkAll(task, targets)
    },

    async close(taskId) {
      for (const repo of store.getTask(taskId)?.repos ?? []) {
        const pr = repo.pullRequest
        if (!pr || pr.state === 'closed' || pr.state === 'merged') continue
        try {
          await gh.run(['pr', 'close', String(pr.number), '--repo', repo.repo])
          store.pullRequestClosed(taskId, repo.name)
        } catch (error) {
          console.error(
            `couldn’t close pull request ${repo.repo}#${pr.number}:`,
            redactSecrets(error instanceof Error ? error.message : String(error)),
          )
        }
      }
    },

    async retitle(taskId, title) {
      for (const repo of store.getTask(taskId)?.repos ?? []) {
        const pr = repo.pullRequest
        if (repo.removed || !pr || pr.state === 'closed' || pr.state === 'merged') continue
        await gh.run(['pr', 'edit', String(pr.number), '--repo', repo.repo, '--title', title])
      }
    },

    async reopen(taskId) {
      for (const repo of store.getTask(taskId)?.repos ?? []) {
        const pr = repo.pullRequest
        if (pr?.state !== 'closed') continue
        try {
          await gh.run(['pr', 'reopen', String(pr.number), '--repo', repo.repo])
          const view = await gh
            .run(['pr', 'view', String(pr.number), '--repo', repo.repo, '--json', 'isDraft'])
            .catch(() => '{}')
          const draft = (JSON.parse(view) as { isDraft?: unknown }).isDraft !== false
          store.pullRequestReopened(taskId, repo.name, draft ? 'draft' : 'ready')
        } catch (error) {
          console.error(
            `couldn’t reopen pull request ${repo.repo}#${pr.number}; its branch may be gone:`,
            redactSecrets(error instanceof Error ? error.message : String(error)),
          )
        }
      }
    },
  }
}

export function pullRequestBody(task: PullRequestTask, others: string[]): string {
  const goal = task.goal?.trim() || 'No Task brief yet.'
  const from = task.sourceUrl
    ? `Opened by Ted for ${task.displayId} (${task.sourceUrl}).`
    : `Opened by Ted for ${task.displayId}.`
  const linked = others.length > 0 ? [`Part of the same Task: ${others.join(', ')}`] : []
  const fixes = task.fixes === undefined ? [] : [`Fixes ${task.fixes}`]
  const ref = task.issue?.()
  const issue = ref === undefined ? [] : [issueLine(ref)]
  return [goal, '---', from, ...linked, ...fixes, ...issue].join('\n\n')
}

export function issueLine({ ref, several }: IssueRef): string {
  return several ? `Part of ${ref}` : `Fixes ${ref}`
}

export function withIssueLine(body: string, issue: IssueRef): string {
  const line = issueLine(issue)
  const lines = body.split(/\r?\n/)
  if (lines.includes(line)) return body
  const ref = issue.ref.toLowerCase()
  const kept = lines.filter((l) => {
    const match = /^(?:Fixes|Part of) (\S+)$/.exec(l)
    return match?.[1]?.toLowerCase() !== ref
  })
  const text = kept.join('\n').trimEnd()
  return text === '' ? line : `${text}\n\n${line}`
}

export function parsePullRequestUrl(out: string): { number: number; url: string } | undefined {
  const match = /https?:\/\/\S+\/pull\/(\d+)/.exec(out)
  return match?.[1] ? { number: Number(match[1]), url: match[0] } : undefined
}

export async function detectCi(input: {
  gh: Pick<Gh, 'api' | 'graphql'>
  repo: string
  base: string
  branch: string
  worktree: string
  commit: string
}): Promise<{ ci: boolean; ciSignals: CiSignal[] }> {
  const [owner = '', name = ''] = input.repo.split('/')
  const base = encodeURIComponent(input.base)
  const checks: [CiSignal, () => Promise<boolean>][] = [
    [
      'workflow-files',
      async () => {
        const files = (
          await git.listFiles(input.worktree, input.commit, '.github/workflows')
        ).filter((file) => /\.ya?ml$/.test(file))
        const runs = await Promise.all(
          files.map((file) =>
            git.showFile(input.worktree, input.commit, file).then(
              (text) => runsOnChanges(text, input),
              () => true,
            ),
          ),
        )
        return runs.includes(true)
      },
    ],
    [
      'required-checks',
      async () => {
        const [branch, rules] = await Promise.all([
          input.gh.api(`repos/${owner}/${name}/branches/${base}`).catch(() => undefined),
          input.gh.api(`repos/${owner}/${name}/rules/branches/${base}`).catch(() => undefined),
        ])
        const required = (branch as BranchBody | undefined)?.protection?.required_status_checks
        const fromProtection =
          (required?.contexts?.length ?? 0) > 0 || (required?.checks?.length ?? 0) > 0
        const fromRules =
          Array.isArray(rules) &&
          rules.some((rule: { type?: unknown }) => rule?.type === 'required_status_checks')
        return fromProtection || fromRules
      },
    ],
    [
      'recent-pull-requests',
      async () =>
        pullRequestsHadChecks(
          await input.gh.graphql(recentPullRequestsQuery, { owner, name, base: input.base }),
          input.branch,
        ),
    ],
  ]
  const found = await Promise.all(
    checks.map(async ([signal, check]) => ((await check().catch(() => false)) ? [signal] : [])),
  )
  const ciSignals = found.flat()
  return { ci: ciSignals.length > 0, ciSignals }
}

const field = (value: Json | undefined, key: string): Json | undefined =>
  isObject(value) ? value[key] : undefined

export function pullRequestsHadChecks(result: Untyped, ownBranch: string): boolean {
  const data = isObject(result) ? result.data : undefined
  const nodes = field(field(field(data, 'repository'), 'pullRequests'), 'nodes')
  if (!isArray(nodes)) return false
  return nodes.some((pr) => {
    if (field(pr, 'headRefName') === ownBranch) return false
    const commits = field(field(pr, 'commits'), 'nodes')
    if (!isArray(commits)) return false
    return commits.some((c) => {
      const rollup = field(field(c, 'commit'), 'statusCheckRollup')
      return rollup !== undefined && rollup !== null
    })
  })
}

const recentPullRequestsQuery = `query($owner: String!, $name: String!, $base: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(baseRefName: $base, states: [OPEN, MERGED], first: 10, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        headRefName
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`

interface BranchBody {
  protection?: { required_status_checks?: { contexts?: unknown[]; checks?: unknown[] } }
}

export function listedPullRequests(
  value: Json | undefined,
): { number: number; url: string; head: string }[] {
  if (!isArray(value)) return []
  return value.flatMap((item) => {
    if (!isObject(item)) return []
    const { number, url, headRefOid, isCrossRepository } = item
    return isInteger(number) && isString(url) && isString(headRefOid) && isCrossRepository === false
      ? [{ number, url, head: headRefOid }]
      : []
  })
}
