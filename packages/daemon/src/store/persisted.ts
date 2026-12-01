export interface EventHead {
  global: number
  client: number
}

export interface WaitLimits {
  stalledMs: number
  unansweredMs: number
}

export const waitLimits: WaitLimits = { stalledMs: 10_000, unansweredMs: 120_000 }

const notSaved = 'the event log did not save in time'

export function reached(written: EventHead, committed: EventHead): boolean {
  return (
    written.global > committed.global ||
    (written.global === committed.global && written.client >= committed.client)
  )
}

// The leader runs in a worker whose SQLite calls block it, so a reply can take as long
// as one write. Only time the worker spends answering without progress counts as stalled.
export async function waitForLeader(
  committed: EventHead,
  readWritten: () => Promise<EventHead>,
  limits: WaitLimits = waitLimits,
): Promise<void> {
  let stalled = 0
  let last: EventHead | undefined
  for (;;) {
    const written = await answerWithin(readWritten(), limits.unansweredMs)
    const answered = Date.now()
    if (reached(written, committed)) return
    const moved = last && (written.global !== last.global || written.client !== last.client)
    last = written
    if (moved) stalled = 0
    await new Promise((resolve) => setTimeout(resolve, 1))
    stalled += Date.now() - answered
    if (stalled > limits.stalledMs) throw new Error(notSaved)
  }
}

function answerWithin<T>(answer: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(notSaved)), ms)
  })
  return Promise.race([answer, late]).finally(() => clearTimeout(timer))
}
