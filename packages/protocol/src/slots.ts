import type { Priority } from './task.ts'

export const busyHold = 'computer is busy'

export function providerOffReason(agent: string): string {
  return `${agent} is off. Enable it in Settings → Providers.`
}

export const waitingForProvider = 'Waiting for a Provider'

export function checkHoldReason(check: string): string {
  return `Waiting for the scheduled check “${check}” to finish`
}

export const busyMarks = {
  cpu: { holdAbove: 0.9, resumeBelow: 0.75 },
  memory: { holdAbove: 0.9, resumeBelow: 0.8 },
} as const

export interface BusyHold {
  cpuInUse?: number
  memoryInUse?: number
  cpuHeld?: true
  memoryHeld?: true
  since: string
  checkedAt: string
}

export const chatKinds = ['coordinator', 'side-chat', 'planning'] as const

export type ChatKind = (typeof chatKinds)[number]

export function isChat(kind: string): kind is ChatKind {
  return (chatKinds as readonly string[]).includes(kind)
}

export type SlotHolder =
  | TaskSlotHolder
  | AutomationSlotHolder
  | PlanSlotHolder
  | CoordinatorSlotHolder
  | DraftSlotHolder
  | SideChatSlotHolder

export interface SideChatSlotHolder {
  kind: 'side-chat'
  runId: string
  factoryId: string
  name: string
  runs: number
}

export interface DraftSlotHolder {
  kind: 'automation-draft'
  runId: string
  name: string
  factoryId: string
  runs: number
}

export interface CoordinatorSlotHolder {
  kind: 'coordinator'
  runId: string
  factoryId: string
  name: string
  runs: number
}

export interface PlanSlotHolder {
  kind: 'planning'
  runId: string
  planId: string
  name: string
  factoryId: string
  runs: number
}

export interface AutomationSlotHolder {
  kind: 'automation'
  runId: string
  automationId: string
  name: string
  factoryId: string
  runs: number
}

export interface TaskSlotHolder {
  kind: 'task'
  taskId: string
  displayId: string
  title: string
  factoryId: string
  runs: number
  subAgents: number
  settingUp: boolean
}

export type QueuedForSlot =
  | { kind: 'side-chat'; place: number; runId: string; factoryId: string; name: string }
  | { kind: 'automation-draft'; place: number; runId: string; name: string; factoryId: string }
  | { kind: 'coordinator'; place: number; runId: string; factoryId: string; name: string }
  | {
      kind: 'task'
      place: number
      taskId: string
      displayId: string
      title: string
      factoryId: string
      priority: Priority
      setup?: true
    }
  | {
      kind: 'sub-agent'
      place: number
      runId: string
      name: string
      taskId: string
      displayId: string
      factoryId: string
    }
  | {
      kind: 'planning'
      place: number
      runId: string
      planId: string
      name: string
      factoryId: string
    }
  | {
      kind: 'automation'
      place: number
      runId: string
      automationId: string
      name: string
      factoryId: string
    }

export interface FactorySlots {
  factoryId: string
  cap: number
  working: number
}

export interface CheckingTask {
  taskId: string
  displayId: string
  title: string
  factoryId: string
  place?: number
}

export interface SlotChecks {
  running: number
  waiting: number
  tasks: CheckingTask[]
  scheduled: { running: number; waiting: number }
}

export const noChecks: SlotChecks = {
  running: 0,
  waiting: 0,
  tasks: [],
  scheduled: { running: 0, waiting: 0 },
}

export interface RunSlots {
  limit: number
  working: number
  queued: number
  holders: SlotHolder[]
  queue: QueuedForSlot[]
  factories: FactorySlots[]
  checks: SlotChecks
  busy?: BusyHold
  checkHold?: string
}
