import type { AgentKind } from '@ted/protocol'

interface SignOut {
  provider?: string
}

interface Mark extends SignOut {
  stamp: string | undefined
  tryNext: boolean
  testRunId?: string
}

interface Options {
  fromReason(kind: AgentKind, reason: string): SignOut | undefined
  changedAt(kind: AgentKind): number | undefined
  hasStampReader(kind: AgentKind): boolean
  stamp(kind: AgentKind): string | undefined
  probeRun(kind: AgentKind): string | undefined
}

export function createRunSignOuts(options: Options) {
  const marks = new Map<AgentKind, Mark>()

  function tryRun(kind: AgentKind, mark: Mark): boolean {
    const stamp = options.stamp(kind)
    const testRunId = options.probeRun(kind)
    if (testRunId === undefined) return marks.delete(kind)
    marks.set(kind, { ...mark, stamp, tryNext: false, testRunId })
    return false
  }

  return {
    restore(kind: AgentKind, reason: string, pausedSince: string | undefined) {
      const signOut = options.fromReason(kind, reason)
      if (!signOut) return
      const changedAt = options.changedAt(kind)
      const since = Date.parse(pausedSince ?? '')
      marks.set(kind, {
        ...signOut,
        stamp: options.stamp(kind),
        tryNext: changedAt !== undefined && !(changedAt <= since),
      })
    },
    failed(kind: AgentKind, provider?: string) {
      marks.set(kind, {
        stamp: options.stamp(kind),
        tryNext: false,
        ...(provider !== undefined && { provider }),
      })
    },
    gotThrough(kind: AgentKind) {
      return marks.delete(kind)
    },
    checkAgain(kind: AgentKind) {
      const mark = marks.get(kind)
      if (mark && !options.hasStampReader(kind)) mark.tryNext = true
    },
    checked(kind: AgentKind, loginReady: boolean) {
      const mark = marks.get(kind)
      if (!mark || !loginReady) return
      if (mark.tryNext || (options.hasStampReader(kind) && options.stamp(kind) !== mark.stamp))
        tryRun(kind, mark)
    },
    testEnded(kind: AgentKind, runId: string) {
      const mark = marks.get(kind)
      return mark?.testRunId === runId && tryRun(kind, mark)
    },
    current(kind: AgentKind): SignOut | undefined {
      const mark = marks.get(kind)
      if (!mark) return undefined
      return mark.provider === undefined ? {} : { provider: mark.provider }
    },
  }
}
