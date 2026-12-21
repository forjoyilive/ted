import { type DaemonClient, DaemonRequestError } from '@ted/protocol'

// Electron serializes errors without their status, so handle missing app data before IPC.
function nullOnStatus<T>(request: Promise<T>, status: number): Promise<T | null> {
  return request.catch((error: unknown) => {
    if (error instanceof DaemonRequestError && error.status === status) return null
    throw error
  })
}

export function taskBrief(client: DaemonClient, taskId: string) {
  return nullOnStatus(client.getBrief(taskId), 404)
}

export function getAutomation(client: DaemonClient, id: string) {
  return nullOnStatus(client.getAutomation(id), 404)
}

export function getMemoryUse(client: DaemonClient) {
  return nullOnStatus(client.getMemoryUse(), 503)
}
