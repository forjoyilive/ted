import { Agent, request as httpRequest, type IncomingMessage } from 'node:http'
import type { Activity, OpenAppResult } from './activity.ts'
import type {
  AgentAvailability,
  ChangeAgentAvailabilityRequest,
  ChangeAgentAvailabilityResult,
} from './agent-availability.ts'
import type { ApiCostReport } from './api-cost.ts'
import type {
  AppCapture,
  AppLog,
  AppRef,
  RecordAppRequest,
  RestartAppRequest,
  SimulatorSlots,
  StartAppRequest,
  TaskApp,
} from './app.ts'
import {
  bodyHash,
  daemonProof,
  equalHex,
  newNonce,
  responseMac,
  responseMacHeader,
  signRequest,
} from './app-auth.ts'
import type { AsanaConfiguration, AsanaStatus } from './asana.ts'
import type { AsanaImportPreview, AsanaImportRequest, AsanaImportResult } from './asana-import.ts'
import type {
  AsanaChoicesPage,
  AsanaIntakeCheck,
  AsanaIntakeRequest,
  AsanaIntakeResult,
  AsanaIntakeScope,
} from './asana-intake.ts'
import type { AsanaProjectList, AsanaProjectListName } from './asana-sync.ts'
import type {
  AnswerAutomationRequest,
  Automation,
  AutomationDetail,
  AutomationPromptDraft,
  AutomationRequest,
  AutomationRun,
  AutomationRunOutput,
  AutomationRunRow,
  AutomationTemplate,
  CreateAutomationRequest,
  DraftAutomationPromptRequest,
  EditAutomationRequest,
  SchedulePreview,
} from './automation.ts'
import type {
  AutomationCardAnswer,
  AutomationDraftBody,
  AutomationDraftResult,
} from './automation-card.ts'
import type { SetTaskAutopilotRequest } from './autopilot.ts'
import type { SetBacklogStartsRequest } from './backlog-starts.ts'
import type { Banner, BannerActionInput } from './banner.ts'
import type { BrowserCommand, BrowserReply, BrowserRequest, BrowserResult } from './browser.ts'
import type {
  CommitChanges,
  DraftLineCommentRequest,
  FileDiff,
  LineComment,
  PullRequestChanges,
  TaskChanges,
  TaskCommit,
} from './changes.ts'
import type { RunChat, RunMessage, RunSummary } from './chat.ts'
import type {
  AgentDraftAnswer,
  AgentSummary,
  ChatCommandResult,
  ChatRequest,
  PostChatRequest,
  RunChatCommandRequest,
} from './chat-agent.ts'
import type {
  BaseConflictFound,
  CheckOutput,
  CheckRun,
  CheckRunReport,
  RunChecksRequest,
  SendBack,
} from './checks.ts'
import type { CommandLineStatus } from './command-line.ts'
import type {
  Coordinator,
  CoordinatorAction,
  CoordinatorChatSummary,
  CoordinatorConfirmationAnswer,
  CoordinatorCreate,
  CoordinatorMessage,
  CoordinatorOperation,
  CoordinatorReceipt,
  CoordinatorRemoval,
  CoordinatorRemovalKind,
  CoordinatorRemovalResult,
  CoordinatorStatus,
  CoordinatorTaskQuery,
  CoordinatorTransfer,
} from './coordinator.ts'
import { coordinatorTaskSearch } from './coordinator-parsers.ts'
import type { CallerInfo, DaemonInfo } from './daemon-info.ts'
import { type DashboardRange, type DashboardReport, isPreset } from './dashboard.ts'
import type {
  BackupsSummary,
  DataStatus,
  RestoreBackupRequest,
  RestoreBackupResult,
  ShutdownRequest,
} from './data.ts'
import type { DeviceRequest, DeviceResult } from './device.ts'
import type { Diagnostics, DiagnosticsUsage, LogText } from './diagnostics.ts'
import type { DaemonEvent } from './events.ts'
import type {
  ApproveExecution,
  ExecutionEndpoint,
  ExecutionGrant,
  ExecutionMachines,
  ExecutionOffer,
} from './execution-pairing.ts'
import type { FactoryExport } from './export.ts'
import type {
  AddFactoryRequest,
  CheckRepoRequest,
  CreateFactoryRequest,
  Factory,
  FactoryLayout,
  FactoryRemoval,
  RemoveFactoryRequest,
  ReorderFactoriesRequest,
  RepoCheck,
  RepoRemoval,
  SetFactoryNotificationsRequest,
} from './factory.ts'
import type { FactoryIcon, SetFactoryIconRequest } from './factory-icon.ts'
import type {
  CheckTry,
  CheckTryOutput,
  CheckTryRequest,
  CheckTryTask,
  DriftCounts,
  FactorySettingsChanges,
  FactorySettingsView,
  LibraryChanges,
  LibraryPreview,
  LibraryView,
  MergeSettingsRequest,
  RenameFactoryRequest,
  SaveLibraryRequest,
  SaveSettingsRequest,
  SaveSettingsResult,
  SettingsPreview,
} from './factory-settings.ts'
import type {
  AssessFailureRequest,
  FailureCase,
  FailureContext,
  RecordFailureRequest,
  ResolveFailureRequest,
  ValidationObligations,
} from './failures.ts'
import type { GitHubIntakeRequest, GitHubIntakeResult, GitHubIntakeScope } from './github-intake.ts'
import type {
  GitHubNameCheck,
  GitHubNameRequest,
  GitHubSetupPlan,
  GitHubSetupPlanRequest,
  GitHubSetupStepRequest,
  GitHubSetupStepResult,
} from './github-setup.ts'
import type { FactoryGuide } from './guide.ts'
import type { AgentHealth, AgentModels } from './health.ts'
import type { IntegrationsHealth, RunFixRequest, RunFixResult } from './integrations.ts'
import type {
  LinearIntakeChoices,
  LinearIntakeScope,
  LinearIssueLink,
  LinearLookup,
  LinearStatus,
  SaveLinearKeyRequest,
} from './linear.ts'
import type { LinearIntakeRequest, LinearIntakeResult } from './linear-intake.ts'
import type { MemoryUse } from './memory.ts'
import type { MessageBox, MessageDraftState, SaveMessageDraftRequest } from './message-draft.ts'
import type {
  OutsideCommandAllowance,
  OutsideCommandAnswer,
  RunOutsideCommandRequest,
  RunOutsideCommandResult,
} from './outside-command.ts'
import { isObject, isOneOf, isString, type Untyped } from './parse.ts'
import type { PeerDetail, PeerInbox, PeerMessage, PeerPage, SendPeerMessage } from './peers.ts'
import type {
  PairedPhones,
  PhonePairingDecision,
  PhonePairingOffer,
  PhonePairingState,
} from './phones.ts'
import type {
  ChatArchiveExpiry,
  Plan,
  PlanDetail,
  PlanInboxItem,
  PlanRequest,
  PostPlanRequest,
  ResumePlanRequest,
  StartPlanRequest,
} from './plan.ts'
import type { PresenceReport } from './presence.ts'
import type {
  AgentKind,
  Run,
  RunWithConversation,
  StartDevRunRequest,
  StartSubAgentRequest,
  SubAgent,
  SubAgentWait,
} from './run.ts'
import type { AutomationSchedule } from './schedule.ts'
import type { SearchResults } from './search.ts'
import type { MachineSettings, Profile } from './settings.ts'
import type {
  FoundEditor,
  OpenInEditorRequest,
  ShellChange,
  ShellOutput,
  ShellOutputQuery,
  ShellSize,
  ShellWorkspace,
  TaskShell,
} from './shell.ts'
import type { SideChat } from './side-chat.ts'
import type { RunSlots } from './slots.ts'
import type { ProfileResult, SlowMoments } from './slow.ts'
import type {
  RemoveClonesResult,
  StorageFolderChange,
  StorageFolderLocation,
  StorageStatus,
} from './storage.ts'
import type {
  AgentStageId,
  AnswerRequest,
  AnswerTedStopsRequest,
  ArchiveDoneResult,
  ArchiveExpiry,
  ArchiveTaskRequest,
  Attachment,
  AttachmentBytes,
  AttachmentRef,
  CancelMergeRequest,
  CleanupStepReport,
  CloseRoundRequest,
  Comment,
  CreatedTask,
  CreateTaskRequest,
  DeleteTaskRequest,
  DescriptionVersion,
  EditTaskRequest,
  FollowUpRequest,
  InboxItem,
  MarkDoneRequest,
  MoveTaskRequest,
  OutcomeResult,
  PostCommentRequest,
  Priority,
  ReportCleanupStepRequest,
  ReportOutcomeRequest,
  RepoSetupReport,
  RequestArchiveRequest,
  ResumeTaskRequest,
  SaveTaskDraftRequest,
  SetClarifyDepthRequest,
  SetPriorityRequest,
  SetPullRequestTitleRequest,
  SetTaskLeadRequest,
  SetTaskParentRequest,
  SetTaskReposRequest,
  TalkThroughRequest,
  TalkThroughResult,
  Task,
  TaskBrief,
  TaskDefaults,
  TaskDraftState,
  TaskHierarchy,
  TaskHierarchyPreview,
  TaskReposResult,
  TedStoppedTask,
  ThreadEvent,
  UnarchiveTaskRequest,
} from './task.ts'
import type { TaskFileContent, TaskFiles } from './task-files.ts'
import type { SetTaskGatesRequest, TaskGates } from './task-gates.ts'
import type {
  MoveToFactoryRequest,
  OtherFactory,
  RequestMoveRequest,
  TaskMoved,
  TaskMovePlan,
} from './task-move.ts'
import type {
  RegisterTestInvocation,
  TestInvocationRegistration,
  TestInvocationSummary,
  TestInvocationUpdate,
} from './test-invocations.ts'
import type { UpdateWork } from './update.ts'
import type { SnoozedRequest, WaitingRequest } from './waiting.ts'
import type { FactoryBoard, StageEntry } from './workflow.ts'

export class DaemonUnreachableError extends Error {}

let sharedAgent: Agent | undefined
const agent = () => {
  sharedAgent ??= new Agent({ keepAlive: false })
  return sharedAgent
}

export class DaemonRequestError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export interface Subscription {
  close(): void
}

const asanaPage = (offset?: string) =>
  offset === undefined ? '' : `?offset=${encodeURIComponent(offset)}`

export class DaemonClient {
  readonly #info: DaemonInfo
  readonly #token: string
  readonly #appKey: string | undefined
  readonly #idleTimeoutMs: number

  constructor(
    info: DaemonInfo,
    token: string = info.token,
    { idleTimeoutMs = 300_000, appKey }: { idleTimeoutMs?: number; appKey?: string } = {},
  ) {
    this.#info = info
    this.#token = token
    this.#appKey = appKey
    this.#idleTimeoutMs = idleTimeoutMs
  }

  createPhonePairing(): Promise<PhonePairingOffer> {
    return this.#request('POST', '/phones/pairings')
  }
  currentPhonePairing(): Promise<PhonePairingState> {
    return this.#request('GET', '/phones/pairings/current')
  }
  cancelPhonePairing(): Promise<PhonePairingState> {
    return this.#request('DELETE', '/phones/pairings/current')
  }
  approvePhonePairing(input: PhonePairingDecision): Promise<PhonePairingState> {
    return this.#request('POST', '/phones/pairings/current/approve', input)
  }
  refusePhonePairing(input: PhonePairingDecision): Promise<PhonePairingState> {
    return this.#request('POST', '/phones/pairings/current/refuse', input)
  }
  pairedPhones(): Promise<PairedPhones> {
    return this.#request('GET', '/phones')
  }
  removePhone(id: string): Promise<PairedPhones> {
    return this.#request('DELETE', `/phones/${encodeURIComponent(id)}`)
  }
  reportPresence(input: PresenceReport): Promise<PresenceReport> {
    return this.#request('POST', '/presence', input)
  }
  executionMachines(): Promise<ExecutionMachines> {
    return this.#request('GET', '/execution/machines')
  }
  configureExecution(input: ExecutionEndpoint): Promise<ExecutionMachines> {
    return this.#request('POST', '/execution/configure', input)
  }
  cancelExecutionEnrollment(): Promise<unknown> {
    return this.#request('POST', '/execution/cancel-enrollment')
  }
  createExecutionEnrollment(): Promise<ExecutionOffer> {
    return this.#request('POST', '/execution/enrollment')
  }
  approveExecution(input: ApproveExecution): Promise<ExecutionGrant> {
    return this.#request('POST', '/execution/approve', input)
  }
  rejectExecution(input: { id: string }): Promise<unknown> {
    return this.#request('POST', '/execution/reject', input)
  }
  revokeExecution(input: { id: string }): Promise<unknown> {
    return this.#request('POST', '/execution/revoke', input)
  }

  async provesAppKey(): Promise<boolean> {
    if (this.#appKey === undefined) return false
    const nonce = newNonce()
    const res = await this.#send('GET', '/caller', undefined, undefined, undefined, nonce)
    const { kind, proof } = (await this.#json(res)) as CallerInfo
    return (
      kind === 'app' &&
      proof !== undefined &&
      equalHex(proof, daemonProof(this.#appKey, nonce, this.#info.port))
    )
  }

  listAutomations(factory?: string): Promise<Automation[]> {
    return this.#request('GET', `/automations${factoryQuery(factory)}`)
  }

  getAutomation(ref: string, factory?: string): Promise<AutomationDetail> {
    return this.#request('GET', `/automations/${encodeURIComponent(ref)}${factoryQuery(factory)}`)
  }

  draftAutomationPrompt(input: DraftAutomationPromptRequest): Promise<AutomationPromptDraft> {
    return this.#request('POST', '/automation-prompt-drafts', input)
  }

  getAutomationPromptDraft(id: string): Promise<AutomationPromptDraft> {
    return this.#request('GET', `/automation-prompt-drafts/${encodeURIComponent(id)}`)
  }

  cancelAutomationPromptDraft(id: string): Promise<AutomationPromptDraft> {
    return this.#request('DELETE', `/automation-prompt-drafts/${encodeURIComponent(id)}`)
  }

  automationTemplates(): Promise<AutomationTemplate[]> {
    return this.#request('GET', '/automations/templates')
  }

  automationRequests(): Promise<AutomationRequest[]> {
    return this.#request('GET', '/automations/requests')
  }

  previewSchedule(schedule: AutomationSchedule): Promise<SchedulePreview> {
    return this.#request('POST', '/automations/schedule-preview', {
      schedule,
    })
  }

  createAutomation(input: CreateAutomationRequest): Promise<Automation> {
    return this.#request('POST', '/automations', input)
  }

  editAutomation(ref: string, input: EditAutomationRequest, factory?: string): Promise<Automation> {
    return this.#request(
      'PATCH',
      `/automations/${encodeURIComponent(ref)}${factoryQuery(factory)}`,
      input,
    )
  }

  setAutomationOn(ref: string, on: boolean, factory?: string): Promise<Automation> {
    const action = on ? 'enable' : 'disable'
    return this.#request(
      'POST',
      `/automations/${encodeURIComponent(ref)}/${action}${factoryQuery(factory)}`,
      {},
    )
  }

  runAutomation(ref: string, factory?: string): Promise<AutomationRun> {
    return this.#request(
      'POST',
      `/automations/${encodeURIComponent(ref)}/run${factoryQuery(factory)}`,
      {},
    )
  }

  automationRunOutput(runId: string): Promise<AutomationRunOutput> {
    return this.#request('GET', `/automation-runs/${encodeURIComponent(runId)}/output`)
  }

  retryAutomationRun(runId: string): Promise<AutomationRun> {
    return this.#request('POST', `/automation-runs/${encodeURIComponent(runId)}/retry`, {})
  }

  automationRuns(): Promise<AutomationRunRow[]> {
    return this.#request('GET', '/automation-runs')
  }

  startAutomationRunNow(runId: string): Promise<AutomationRunRow> {
    return this.#request('POST', `/automation-runs/${encodeURIComponent(runId)}/start`, {})
  }

  stopAutomationRun(runId: string): Promise<AutomationRunRow> {
    return this.#request('POST', `/automation-runs/${encodeURIComponent(runId)}/stop`, {})
  }

  deleteAutomation(ref: string, factory?: string): Promise<{ deleted: boolean }> {
    return this.#request(
      'DELETE',
      `/automations/${encodeURIComponent(ref)}${factoryQuery(factory)}`,
    )
  }

  postAutomationComment(input: { body: string; choices?: string[] }): Promise<AutomationRequest> {
    return this.#request('POST', '/automation-runs/comments', input)
  }

  noteAutomationTask(ref: string, body: string): Promise<{ taskId: string; displayId: string }> {
    return this.#request('POST', `/automation-runs/tasks/${encodeURIComponent(ref)}/note`, {
      body,
    })
  }

  startAutomationTask(ref: string): Promise<{ taskId: string; displayId: string }> {
    return this.#request('POST', `/automation-runs/tasks/${encodeURIComponent(ref)}/start`, {})
  }

  reportAutomationRun(summary: string): Promise<{ reported: true }> {
    return this.#request('POST', '/automation-runs/report', { summary })
  }

  answerAutomationRequest(id: string, answer: AnswerAutomationRequest): Promise<AutomationRequest> {
    return this.#request('POST', `/automation-requests/${encodeURIComponent(id)}/answer`, answer)
  }

  listPlans(factory?: string): Promise<Plan[]> {
    return this.#request('GET', `/plans${factoryQuery(factory)}`)
  }

  coordinatorChats(factoryId: string): Promise<CoordinatorChatSummary[]> {
    return this.#request('GET', `/factories/${encodeURIComponent(factoryId)}/coordinator-chats`)
  }

  startCoordinatorChat(factoryId: string, input: CoordinatorMessage): Promise<Coordinator> {
    return this.#request(
      'POST',
      `/factories/${encodeURIComponent(factoryId)}/coordinator-chats`,
      input,
    )
  }

  coordinator(chatId: string): Promise<Coordinator> {
    return this.#request('GET', `/coordinator-chats/${encodeURIComponent(chatId)}`)
  }

  coordinatorChat(chatId: string): Promise<RunChat> {
    return this.#request('GET', `/coordinator-chats/${encodeURIComponent(chatId)}/chat`)
  }

  coordinatorStatuses(): Promise<CoordinatorStatus[]> {
    return this.#request('GET', '/coordinators')
  }

  messageCoordinator(chatId: string, input: CoordinatorMessage): Promise<Coordinator> {
    return this.#request('POST', `/coordinator-chats/${encodeURIComponent(chatId)}/messages`, input)
  }

  stopCoordinator(chatId: string): Promise<Coordinator> {
    return this.#request('POST', `/coordinator-chats/${encodeURIComponent(chatId)}/stop`)
  }

  retryCoordinator(chatId: string): Promise<Coordinator> {
    return this.#request('POST', `/coordinator-chats/${encodeURIComponent(chatId)}/retry`)
  }

  renameCoordinatorChat(chatId: string, title: string): Promise<Coordinator> {
    return this.#request('PATCH', `/coordinator-chats/${encodeURIComponent(chatId)}`, { title })
  }

  archiveCoordinatorChat(chatId: string): Promise<Coordinator> {
    return this.#request('POST', `/coordinator-chats/${encodeURIComponent(chatId)}/archive`, {})
  }

  unarchiveCoordinatorChat(chatId: string): Promise<Coordinator> {
    return this.#request('POST', `/coordinator-chats/${encodeURIComponent(chatId)}/unarchive`, {})
  }

  deleteCoordinatorChat(chatId: string): Promise<null> {
    return this.#request('DELETE', `/coordinator-chats/${encodeURIComponent(chatId)}`)
  }

  coordinatorTasks(query: CoordinatorTaskQuery = {}): Promise<{ context: string }> {
    return this.#request('GET', `/coordinator/tasks${coordinatorTaskSearch(query)}`)
  }

  coordinatorTask(id: string, offset = 0): Promise<{ context: string }> {
    return this.#request('GET', `/coordinator/tasks/${encodeURIComponent(id)}?offset=${offset}`)
  }

  coordinatorCreate(input: CoordinatorCreate): Promise<CoordinatorReceipt> {
    return this.#request('POST', '/coordinator/tasks', input)
  }

  coordinatorAct(
    id: string,
    action: CoordinatorOperation,
    input: CoordinatorAction,
  ): Promise<CoordinatorReceipt> {
    return this.#request('POST', `/coordinator/tasks/${encodeURIComponent(id)}/${action}`, input)
  }

  coordinatorRemove(
    kind: CoordinatorRemovalKind,
    input: CoordinatorRemoval,
  ): Promise<CoordinatorRemovalResult> {
    return this.#request('POST', `/coordinator/${kind}`, input)
  }

  coordinatorTransfer(input: CoordinatorTransfer): Promise<CoordinatorRemovalResult> {
    return this.#request('POST', '/coordinator/transfer', input)
  }

  answerCoordinatorConfirmation(
    chatId: string,
    confirmationId: string,
    answer: CoordinatorConfirmationAnswer,
  ): Promise<Coordinator> {
    return this.#request(
      'POST',
      `/coordinator-chats/${encodeURIComponent(chatId)}/confirmations/${encodeURIComponent(confirmationId)}`,
      answer,
    )
  }

  coordinatorAutomations(): Promise<{ context: string }> {
    return this.#request('GET', '/coordinator/automations')
  }

  coordinatorAutomation(ref: string): Promise<{ context: string }> {
    return this.#request('GET', `/coordinator/automations/${encodeURIComponent(ref)}`)
  }

  draftAutomation(input: AutomationDraftBody): Promise<AutomationDraftResult> {
    return this.#request('POST', '/coordinator/automation-drafts', input)
  }

  answerAutomationCard(
    chatId: string,
    cardId: string,
    answer: AutomationCardAnswer,
  ): Promise<Coordinator> {
    return this.#request(
      'POST',
      `/coordinator-chats/${encodeURIComponent(chatId)}/automation-cards/${encodeURIComponent(cardId)}`,
      answer,
    )
  }

  factoryAgents(factoryId: string): Promise<AgentSummary[]> {
    return this.#request('GET', `/factories/${encodeURIComponent(factoryId)}/agents`)
  }

  coordinatorAgents(): Promise<{ context: string }> {
    return this.#request('GET', '/coordinator/agents')
  }

  answerAgentDraft(
    chatId: string,
    requestId: string,
    answer: AgentDraftAnswer,
  ): Promise<Coordinator> {
    return this.#request(
      'POST',
      `/coordinator-chats/${encodeURIComponent(chatId)}/requests/${encodeURIComponent(requestId)}/agent`,
      answer,
    )
  }

  postChatRequest(input: PostChatRequest): Promise<ChatRequest> {
    return this.#request('POST', '/coordinator/requests', input)
  }

  runChatCommand(input: RunChatCommandRequest): Promise<ChatCommandResult> {
    return this.#request('POST', '/chat-commands', input)
  }

  waitForChatCommand(id: string): Promise<ChatCommandResult> {
    return this.#request('GET', `/chat-commands/${encodeURIComponent(id)}`)
  }

  runOutsideCommand(input: RunOutsideCommandRequest): Promise<RunOutsideCommandResult> {
    return this.#request('POST', '/chat-outside-commands', input)
  }

  answerOutsideCommand(
    chatId: string,
    requestId: string,
    answer: OutsideCommandAnswer,
  ): Promise<Coordinator> {
    return this.#request(
      'POST',
      `/coordinator-chats/${encodeURIComponent(chatId)}/requests/${encodeURIComponent(requestId)}/outside-command`,
      answer,
    )
  }

  stopOutsideCommand(chatId: string): Promise<Coordinator> {
    return this.#request(
      'POST',
      `/coordinator-chats/${encodeURIComponent(chatId)}/outside-command/stop`,
    )
  }

  outsideCommandAllowances(factoryId: string): Promise<OutsideCommandAllowance[]> {
    return this.#request(
      'GET',
      `/factories/${encodeURIComponent(factoryId)}/outside-command-allowances`,
    )
  }

  removeOutsideCommandAllowance(
    factoryId: string,
    allowanceId: string,
  ): Promise<OutsideCommandAllowance[]> {
    return this.#request(
      'DELETE',
      `/factories/${encodeURIComponent(factoryId)}/outside-command-allowances/${encodeURIComponent(allowanceId)}`,
    )
  }

  answerChatRequest(
    chatId: string,
    requestId: string,
    answer: AnswerRequest,
  ): Promise<Coordinator> {
    return this.#request(
      'POST',
      `/coordinator-chats/${encodeURIComponent(chatId)}/requests/${encodeURIComponent(requestId)}/answer`,
      answer,
    )
  }

  getPlan(id: string): Promise<PlanDetail> {
    return this.#request('GET', `/plans/${encodeURIComponent(id)}`)
  }

  startPlan(input: StartPlanRequest): Promise<Plan> {
    return this.#request('POST', '/plans', input)
  }

  renamePlan(id: string, title: string): Promise<Plan> {
    return this.#request('PATCH', `/plans/${encodeURIComponent(id)}`, { title })
  }

  stopPlan(id: string): Promise<Plan> {
    return this.#request('POST', `/plans/${encodeURIComponent(id)}/stop`, {})
  }

  resumePlan(id: string, input: ResumePlanRequest = {}): Promise<Plan> {
    return this.#request('POST', `/plans/${encodeURIComponent(id)}/resume`, input)
  }

  archivePlan(id: string): Promise<Plan> {
    return this.#request('POST', `/plans/${encodeURIComponent(id)}/archive`, {})
  }

  unarchivePlan(id: string): Promise<Plan> {
    return this.#request('POST', `/plans/${encodeURIComponent(id)}/unarchive`, {})
  }

  deletePlan(id: string): Promise<{ deleted: true }> {
    return this.#request('DELETE', `/plans/${encodeURIComponent(id)}`)
  }

  planInbox(): Promise<PlanInboxItem[]> {
    return this.#request('GET', '/plan-requests')
  }

  postPlanRequest(input: PostPlanRequest): Promise<PlanRequest> {
    return this.#request('POST', '/plan-runs/requests', input)
  }

  answerPlanRequest(id: string, answer: AnswerRequest): Promise<PlanRequest> {
    return this.#request('POST', `/plan-requests/${encodeURIComponent(id)}/answer`, answer)
  }

  peers(offset = 0): Promise<PeerPage> {
    return this.#request('GET', `/peers?offset=${offset}`)
  }

  peer(ref: string): Promise<PeerDetail> {
    return this.#request('GET', `/peers/tasks/${encodeURIComponent(ref)}`)
  }

  watchPeers(cursor: string, timeout = 25): Promise<PeerPage> {
    return this.#request(
      'GET',
      `/peers/watch?cursor=${encodeURIComponent(cursor)}&timeout=${timeout}`,
    )
  }

  sendPeer(ref: string, input: SendPeerMessage): Promise<PeerMessage> {
    return this.#request('POST', `/peers/tasks/${encodeURIComponent(ref)}/messages`, input)
  }

  peerInbox(offset = 0): Promise<PeerInbox> {
    return this.#request('GET', `/peers/inbox?offset=${offset}`)
  }

  listTasks(): Promise<Task[]> {
    return this.#request('GET', '/tasks')
  }

  async taskDraft(factoryId: string): Promise<TaskDraftState> {
    const route = `/factories/${encodeURIComponent(factoryId)}/task-draft`
    try {
      return await this.#request('GET', route)
    } catch (error) {
      if (!(error instanceof DaemonUnreachableError) || !connectionClosed(error.cause)) throw error
      return this.#request('GET', route)
    }
  }

  saveTaskDraft(factoryId: string, draft: SaveTaskDraftRequest): Promise<TaskDraftState> {
    return this.#request('PUT', `/factories/${encodeURIComponent(factoryId)}/task-draft`, draft)
  }

  messageDraft(box: MessageBox): Promise<MessageDraftState> {
    return this.#request('GET', messageDraftPath(box))
  }

  saveMessageDraft(box: MessageBox, draft: SaveMessageDraftRequest): Promise<MessageDraftState> {
    return this.#request('PUT', messageDraftPath(box), draft)
  }

  createTask(input: CreateTaskRequest): Promise<CreatedTask> {
    return this.#request('POST', '/tasks', input)
  }

  previewAsanaImport(input: AsanaImportRequest): Promise<AsanaImportPreview> {
    return this.#request('POST', '/tasks/asana-preview', input)
  }

  importAsana(input: AsanaImportRequest): Promise<AsanaImportResult> {
    return this.#request('POST', '/tasks/asana-import', input)
  }

  runAsanaIntake(input: AsanaIntakeRequest = {}): Promise<AsanaIntakeResult> {
    return this.#request('POST', '/asana-intake', input)
  }

  runGitHubIntake(input: GitHubIntakeRequest = {}): Promise<GitHubIntakeResult> {
    return this.#request('POST', '/github-intake', input)
  }

  runLinearIntake(input: LinearIntakeRequest = {}): Promise<LinearIntakeResult> {
    return this.#request('POST', '/linear-intake', input)
  }

  setTaskSnooze(ref: string, snoozedUntil: string | null): Promise<Task> {
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}/snooze`, { snoozedUntil })
  }

  startTask(ref: string, request?: import('./task.ts').StartTaskRequest): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/start`, request)
  }

  blockTask(ref: string, by: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/blockers`, { by })
  }

  unblockTask(ref: string, by?: string): Promise<Task> {
    const route = `/tasks/${encodeURIComponent(ref)}/blockers`
    return this.#request('DELETE', by === undefined ? route : `${route}/${encodeURIComponent(by)}`)
  }

  setTaskLead(ref: string, lead: SetTaskLeadRequest): Promise<Task> {
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}/lead`, lead)
  }

  setTaskAutopilot(ref: string, request: SetTaskAutopilotRequest): Promise<Task> {
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}/autopilot`, request)
  }

  answerAutopilot(ref: string, id: string, request: AnswerRequest): Promise<Comment> {
    return this.#request(
      'POST',
      `/tasks/${encodeURIComponent(ref)}/autopilot/${encodeURIComponent(id)}`,
      request,
    )
  }

  taskGates(ref: string): Promise<TaskGates> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/gates`)
  }

  setTaskGates(ref: string, request: SetTaskGatesRequest): Promise<TaskGates> {
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}/gates`, request)
  }

  setClarifyDepth(ref: string, request: SetClarifyDepthRequest): Promise<Task> {
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}/clarify-depth`, request)
  }

  useDefaultModel(ref: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/lead/use-default-model`)
  }

  restartTaskLead(ref: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/lead/restart`)
  }

  moveToBacklog(ref: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/backlog`)
  }

  stopTask(ref: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/stop`)
  }

  resumeTask(ref: string, comment?: string, attachments?: AttachmentRef[]): Promise<Task> {
    const body: ResumeTaskRequest = {
      ...(comment !== undefined && { comment }),
      ...(attachments !== undefined && attachments.length > 0 && { attachments }),
    }
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/resume`, body)
  }

  tedStops(): Promise<TedStoppedTask[]> {
    return this.#request('GET', '/ted-stops')
  }

  answerTedStops(request: AnswerTedStopsRequest): Promise<TedStoppedTask[]> {
    return this.#request('POST', '/ted-stops/answer', request)
  }

  cancelMerge(ref: string, comment: string, attachments?: AttachmentRef[]): Promise<Comment> {
    const body: CancelMergeRequest = {
      comment,
      ...(attachments !== undefined && attachments.length > 0 && { attachments }),
    }
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/cancel-merge`, body)
  }

  markDone(ref: string): Promise<Task> {
    const body: MarkDoneRequest = {}
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/mark-done`, body)
  }

  setPullRequestTitle(
    ref: string,
    request: SetPullRequestTitleRequest,
  ): Promise<{ title: string; message: string }> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/pull-request-title`, request)
  }

  leadDone(ref: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/done`)
  }

  moveTask(ref: string, request: MoveTaskRequest): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/move`, request)
  }

  editTask(ref: string, request: EditTaskRequest): Promise<Task> {
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}`, request)
  }

  taskDescriptions(ref: string): Promise<DescriptionVersion[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/descriptions`)
  }

  search(
    query: string,
    factoryId?: string,
    scope?: 'records' | 'conversations',
  ): Promise<SearchResults> {
    const params = new URLSearchParams({ q: query })
    if (factoryId !== undefined) params.set('factory', factoryId)
    if (scope !== undefined) params.set('scope', scope)
    return this.#request('GET', `/search?${params}`)
  }

  setPriority(ref: string, priority: Priority): Promise<Task> {
    const body: SetPriorityRequest = { priority }
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}/priority`, body)
  }

  archiveTask(ref: string, options: ArchiveTaskRequest = {}): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/archive`, options)
  }

  reportCleanupStep(ref: string, request: ReportCleanupStepRequest): Promise<CleanupStepReport[]> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/cleanup-steps`, request)
  }

  requestArchive(ref: string, request: RequestArchiveRequest): Promise<Comment> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/archive-request`, request)
  }

  followUpTask(ref: string, comment?: string, attachments?: AttachmentRef[]): Promise<Task> {
    const body: FollowUpRequest = {
      ...(comment !== undefined && { comment }),
      ...(attachments !== undefined && attachments.length > 0 && { attachments }),
    }
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/follow-up`, body)
  }

  archiveDone(factory: string): Promise<ArchiveDoneResult> {
    return this.#request('POST', `/factories/${encodeURIComponent(factory)}/archive-done`, {})
  }

  allowLinearSync(ref: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/linear-sync`)
  }

  allowAsanaSync(ref: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/asana-sync`)
  }

  taskHierarchy(ref: string): Promise<TaskHierarchy> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/hierarchy`)
  }

  taskHierarchyPreview(ref: string): Promise<TaskHierarchyPreview> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/hierarchy/preview`)
  }

  setTaskParent(ref: string, request: SetTaskParentRequest): Promise<Task> {
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}/parent`, request)
  }

  unarchiveTask(ref: string, request: UnarchiveTaskRequest = {}): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/unarchive`, request)
  }

  resetTask(ref: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/reset`, {})
  }

  taskMovePlan(ref: string, factoryId: string, requestId?: string): Promise<TaskMovePlan> {
    const request = requestId === undefined ? '' : `&request=${encodeURIComponent(requestId)}`
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/move-plan?factory=${encodeURIComponent(factoryId)}${request}`,
    )
  }

  moveTaskToFactory(ref: string, request: MoveToFactoryRequest): Promise<TaskMoved> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/move-to-factory`, request)
  }

  requestMove(ref: string, request: RequestMoveRequest): Promise<Comment> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/move-request`, request)
  }

  otherFactories(): Promise<OtherFactory[]> {
    return this.#request('GET', '/factories/others')
  }

  async deleteTask(ref: string, options: DeleteTaskRequest = {}): Promise<void> {
    await this.#request('POST', `/tasks/${encodeURIComponent(ref)}/delete`, options)
  }

  getSlots(): Promise<RunSlots> {
    return this.#request('GET', '/slots')
  }

  listComments(ref: string): Promise<Comment[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/comments`)
  }

  listStageEntries(ref: string): Promise<StageEntry[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/stage-entries`)
  }

  listFailures(ref: string): Promise<FailureCase[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/failures`)
  }
  validationObligations(ref: string): Promise<ValidationObligations> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/validation-obligations`)
  }
  failureContext(ref: string, id: string): Promise<FailureContext> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/failure-contexts/${encodeURIComponent(id)}`,
    )
  }
  captureFailureContext(ref: string): Promise<FailureContext> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/failure-contexts`, {})
  }
  recordFailure(ref: string, input: RecordFailureRequest): Promise<FailureCase> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/failures`, input)
  }
  addFailureEvidence(
    ref: string,
    id: string,
    input: { evidence: string; contextId?: string },
  ): Promise<FailureCase> {
    return this.#request(
      'POST',
      `/tasks/${encodeURIComponent(ref)}/failures/${encodeURIComponent(id)}/evidence`,
      input,
    )
  }
  assessFailure(ref: string, id: string, input: AssessFailureRequest): Promise<FailureCase> {
    return this.#request(
      'POST',
      `/tasks/${encodeURIComponent(ref)}/failures/${encodeURIComponent(id)}/assessments`,
      input,
    )
  }
  verifyFailure(ref: string, id: string, evidence: string, fixedBy?: string): Promise<FailureCase> {
    return this.#request(
      'POST',
      `/tasks/${encodeURIComponent(ref)}/failures/${encodeURIComponent(id)}/verification`,
      { evidence, ...(fixedBy !== undefined && { fixedBy }) },
    )
  }
  chooseFailureFix(ref: string, id: string, reason: string): Promise<FailureCase> {
    return this.#request(
      'POST',
      `/tasks/${encodeURIComponent(ref)}/failures/${encodeURIComponent(id)}/lead-fix`,
      { reason },
    )
  }
  requestFailureDecision(ref: string, id: string): Promise<FailureCase> {
    return this.#request(
      'POST',
      `/tasks/${encodeURIComponent(ref)}/failures/${encodeURIComponent(id)}/decision`,
      {},
    )
  }
  resolveFailure(ref: string, id: string, input: ResolveFailureRequest): Promise<FailureCase> {
    return this.#request(
      'POST',
      `/tasks/${encodeURIComponent(ref)}/failures/${encodeURIComponent(id)}/resolve`,
      input,
    )
  }

  registerTestInvocation(
    ref: string,
    input: RegisterTestInvocation,
  ): Promise<TestInvocationRegistration> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/test-invocations`, input)
  }

  async tryRegisterTestInvocation(
    ref: string,
    input: RegisterTestInvocation,
  ): Promise<TestInvocationRegistration | undefined> {
    try {
      const res = await this.#send(
        'POST',
        `/tasks/${encodeURIComponent(ref)}/test-invocations`,
        input,
        AbortSignal.timeout(500),
      )
      return (await this.#json(res)) as TestInvocationRegistration
    } catch {
      return undefined
    }
  }

  testInvocations(ref: string): Promise<TestInvocationSummary> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/test-invocations`)
  }

  async reportTestInvocation(id: string, input: TestInvocationUpdate): Promise<boolean> {
    try {
      const res = await this.#send(
        'POST',
        `/test-invocations/${encodeURIComponent(id)}/reports`,
        input,
        AbortSignal.timeout(500),
      )
      await this.#json(res)
      return true
    } catch {
      return false
    }
  }

  runChecks(ref: string, request: RunChecksRequest = {}): Promise<CheckRun> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/checks`, request)
  }

  getCheckRun(id: string): Promise<CheckRunReport> {
    return this.#request('GET', `/check-runs/${encodeURIComponent(id)}`)
  }

  listCheckRuns(ref: string): Promise<CheckRun[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/check-runs`)
  }

  checkOutput(id: string, index: number, attempt?: 'first'): Promise<CheckOutput> {
    const output = attempt === 'first' ? 'first-output' : 'output'
    return this.#request('GET', `/check-runs/${encodeURIComponent(id)}/checks/${index}/${output}`)
  }

  listSendBacks(ref: string): Promise<SendBack[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/send-backs`)
  }

  listBaseConflicts(ref: string): Promise<BaseConflictFound[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/base-conflicts`)
  }

  listThreadEvents(ref: string): Promise<ThreadEvent[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/events`)
  }

  markCommentsRead(ref: string): Promise<{ read: number }> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/read`)
  }

  postComment(ref: string, comment: string | PostCommentRequest): Promise<Comment> {
    const body = typeof comment === 'string' ? { body: comment } : comment
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/comments`, body)
  }

  listInbox(): Promise<InboxItem[]> {
    return this.#request('GET', '/inbox')
  }

  listAnswered(): Promise<InboxItem[]> {
    return this.#request('GET', '/inbox/answered')
  }

  listWaiting(): Promise<WaitingRequest[]> {
    return this.#request('GET', '/inbox/waiting')
  }

  listSnoozed(): Promise<SnoozedRequest[]> {
    return this.#request('GET', '/inbox/snoozed')
  }

  snoozeRequest(requestId: string, until: string | null): Promise<WaitingRequest | SnoozedRequest> {
    return this.#request('PUT', `/requests/${encodeURIComponent(requestId)}/snooze`, { until })
  }

  answerRequest(commentId: string, answer: AnswerRequest): Promise<Comment> {
    return this.#request('POST', `/comments/${encodeURIComponent(commentId)}/answer`, answer)
  }

  talkThrough(commentId: string, request: TalkThroughRequest = {}): Promise<TalkThroughResult> {
    return this.#request('POST', `/comments/${encodeURIComponent(commentId)}/talk`, request)
  }

  doneTalking(commentId: string): Promise<Comment> {
    return this.#request('POST', `/comments/${encodeURIComponent(commentId)}/done-talking`)
  }

  closeRound(ref: string, request: CloseRoundRequest): Promise<Comment> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/rounds/close`, request)
  }

  writeBrief(ref: string, text: string): Promise<TaskBrief> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/brief`, { text })
  }

  getBrief(ref: string): Promise<TaskBrief> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/brief`)
  }

  setActivity(ref: string, text: string): Promise<Task> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/activity`, { text })
  }

  reportOutcome(ref: string, outcome: ReportOutcomeRequest): Promise<OutcomeResult> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/outcome`, outcome)
  }

  exportFactory(id: string): Promise<FactoryExport> {
    return this.#request('GET', `/factories/${encodeURIComponent(id)}/export`)
  }

  listFactories(): Promise<Factory[]> {
    return this.#request('GET', '/factories')
  }

  dashboard(range: DashboardRange, factoryIds: readonly string[] = []): Promise<DashboardReport> {
    const query = new URLSearchParams(isPreset(range) ? { range } : { ...range })
    for (const id of factoryIds) query.append('factory', id)
    return this.#request('GET', `/dashboard?${query}`)
  }

  factoryBoard(factoryId: string): Promise<FactoryBoard> {
    return this.#request('GET', `/factories/${encodeURIComponent(factoryId)}/board`)
  }

  taskDefaults(factoryId: string): Promise<TaskDefaults> {
    return this.#request('GET', `/factories/${encodeURIComponent(factoryId)}/task-defaults`)
  }

  uploadAttachment(
    file: { name: string; mediaType: string },
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<Attachment> {
    return this.#upload('/attachments', file, bytes)
  }

  uploadTaskAttachment(
    ref: string,
    file: { name: string; mediaType: string },
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<Attachment> {
    return this.#upload(`/tasks/${encodeURIComponent(ref)}/attachments`, file, bytes)
  }

  readAttachment(attachment: Pick<Attachment, 'hash' | 'name'>): Promise<AttachmentBytes> {
    return this.#request(
      'GET',
      `/attachments/${encodeURIComponent(attachment.hash)}/${encodeURIComponent(attachment.name)}`,
    )
  }

  async #upload(
    route: string,
    file: { name: string; mediaType: string },
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<Attachment> {
    const res = await this.#send('POST', route, bytes, undefined, {
      'content-type': file.mediaType || 'application/octet-stream',
      'x-ted-name': encodeURIComponent(file.name),
    })
    return (await this.#json(res)) as Attachment
  }

  setLocalFolder(key: string, path: string): Promise<Factory> {
    return this.#request('PUT', `/factories/${encodeURIComponent(key)}/local-folder`, { path })
  }

  setTaskRepos(ref: string, request: SetTaskReposRequest): Promise<TaskReposResult> {
    return this.#request('PUT', `/tasks/${encodeURIComponent(ref)}/repos`, request)
  }

  repoSetup(ref: string, repo: string): Promise<RepoSetupReport> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/repos/${encodeURIComponent(repo)}/setup`,
    )
  }

  shellWorkspace(ref: string, repo: string): Promise<ShellWorkspace> {
    return this.#request('GET', `${shellRoute(ref, repo)}s`)
  }

  openShellWorkspace(
    ref: string,
    repo: string,
    size: ShellSize,
    create = false,
  ): Promise<ShellWorkspace> {
    return this.#request('POST', `${shellRoute(ref, repo)}s`, { ...size, create })
  }

  changeShellWorkspace(ref: string, repo: string, change: ShellChange): Promise<ShellWorkspace> {
    return this.#request('POST', `${shellRoute(ref, repo)}s/change`, change)
  }

  openShell(ref: string, repo: string, size: ShellSize, id?: string): Promise<TaskShell> {
    return this.#request('POST', shellRoute(ref, repo, '', id), size)
  }

  restartShell(ref: string, repo: string, size: ShellSize, id?: string): Promise<TaskShell> {
    return this.#request('POST', shellRoute(ref, repo, '/restart', id), size)
  }

  async writeShell(ref: string, repo: string, data: string, id?: string): Promise<void> {
    await this.#request('POST', shellRoute(ref, repo, '/input', id), { data })
  }

  async resizeShell(ref: string, repo: string, size: ShellSize, id?: string): Promise<void> {
    await this.#request('POST', shellRoute(ref, repo, '/resize', id), size)
  }

  readShell(ref: string, repo: string, query: ShellOutputQuery, id?: string): Promise<ShellOutput> {
    const params = new URLSearchParams({
      generation: String(query.generation),
      from: String(query.from),
      waitMs: String(query.waitMs ?? 0),
    })
    return this.#request('GET', shellRoute(ref, repo, `/output?${params}`, id))
  }

  listEditors(): Promise<FoundEditor[]> {
    return this.#request('GET', '/editors')
  }

  async openInEditor(ref: string, repo: string, request: OpenInEditorRequest = {}): Promise<void> {
    await this.#request(
      'POST',
      `/tasks/${encodeURIComponent(ref)}/repos/${encodeURIComponent(repo)}/open-in-editor`,
      request,
    )
  }

  taskFiles(ref: string): Promise<TaskFiles> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/files`)
  }

  taskFile(ref: string, repo: string, file: string): Promise<TaskFileContent> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/repos/${encodeURIComponent(repo)}/file?path=${encodeURIComponent(file)}`,
    )
  }

  taskChanges(ref: string): Promise<TaskChanges> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/changes`)
  }

  pullRequestChanges(ref: string, repo: string): Promise<PullRequestChanges> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/pull-request-changes/${encodeURIComponent(repo)}`,
    )
  }

  taskCommits(ref: string, ids: readonly string[]): Promise<TaskCommit[]> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/commits?${new URLSearchParams({ ids: ids.join(',') })}`,
    )
  }

  commitChanges(ref: string, commit: string): Promise<CommitChanges> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/commits/${encodeURIComponent(commit)}`,
    )
  }

  fileDiffs(ref: string, repo: string, path?: string): Promise<FileDiff[]> {
    const query = path === undefined ? '' : `?${new URLSearchParams({ path })}`
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/changes/${encodeURIComponent(repo)}/diffs${query}`,
    )
  }

  lineComments(ref: string): Promise<LineComment[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/line-comments`)
  }

  draftLineComment(ref: string, request: DraftLineCommentRequest): Promise<LineComment> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/line-comments`, request)
  }

  editLineComment(id: string, body: string): Promise<LineComment> {
    return this.#request('PATCH', `/line-comments/${encodeURIComponent(id)}`, { body })
  }

  deleteLineComment(id: string): Promise<void> {
    return this.#request('DELETE', `/line-comments/${encodeURIComponent(id)}`)
  }

  discardLineComments(ref: string): Promise<void> {
    return this.#request('DELETE', `/tasks/${encodeURIComponent(ref)}/line-comments`)
  }

  sendLineComments(ref: string): Promise<Comment> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/line-comments/send`)
  }

  browserApp(ref: string, app: { repo: string; name: string }): Promise<TaskApp> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/browser/apps/${encodeURIComponent(app.repo)}/${encodeURIComponent(app.name)}`,
    )
  }

  readBrowserCapture(ref: string, hash: string): Promise<AttachmentBytes> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/browser/captures/${encodeURIComponent(hash)}`,
    )
  }

  runBrowserCommand(runId: string, request: BrowserRequest): Promise<BrowserResult> {
    return this.#request('POST', `/runs/${encodeURIComponent(runId)}/browser`, request)
  }

  runDeviceCommand(runId: string, request: DeviceRequest): Promise<DeviceResult> {
    return this.#request('POST', `/runs/${encodeURIComponent(runId)}/apps/device`, request)
  }

  readRunBrowserCapture(runId: string, hash: string): Promise<AttachmentBytes> {
    return this.#request(
      'GET',
      `/runs/${encodeURIComponent(runId)}/browser/captures/${encodeURIComponent(hash)}`,
    )
  }

  browserCommand(ref: string, request: BrowserRequest): Promise<BrowserResult> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/browser`, request)
  }

  pollBrowser(session: string): Promise<BrowserCommand | null> {
    return this.#request('POST', '/browser/poll', { session })
  }

  replyBrowser(session: string, id: string, reply: BrowserReply): Promise<void> {
    return this.#request('POST', `/browser/${encodeURIComponent(id)}/reply`, { session, ...reply })
  }

  uploadBrowserCapture(
    session: string,
    id: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<Attachment> {
    return this.#upload(
      `/browser/${encodeURIComponent(session)}/${encodeURIComponent(id)}/capture`,
      { name: 'Browser screenshot.png', mediaType: 'image/png' },
      bytes,
    )
  }

  listApps(ref: string): Promise<TaskApp[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/apps`)
  }

  startApp(ref: string, app: StartAppRequest): Promise<TaskApp> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/apps/start`, app)
  }

  stopApp(ref: string, app: AppRef): Promise<TaskApp> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/apps/stop`, app)
  }

  restartApp(ref: string, app: RestartAppRequest): Promise<TaskApp> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/apps/restart`, app)
  }

  showApp(ref: string, app: AppRef): Promise<TaskApp> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/apps/show`, app)
  }

  screenshotApp(ref: string, app: AppRef): Promise<AppCapture> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/apps/screenshot`, app)
  }

  recordApp(ref: string, request: RecordAppRequest): Promise<AppCapture> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/apps/record`, request)
  }

  listRunApps(runId: string): Promise<TaskApp[]> {
    return this.#request('GET', `/runs/${encodeURIComponent(runId)}/apps`)
  }

  startRunApp(runId: string, app: StartAppRequest): Promise<TaskApp> {
    return this.#request('POST', `/runs/${encodeURIComponent(runId)}/apps/start`, app)
  }

  stopRunApp(runId: string, app: AppRef): Promise<TaskApp> {
    return this.#request('POST', `/runs/${encodeURIComponent(runId)}/apps/stop`, app)
  }

  showRunApp(runId: string, app: AppRef): Promise<TaskApp> {
    return this.#request('POST', `/runs/${encodeURIComponent(runId)}/apps/show`, app)
  }

  runAppLog(runId: string, app: { repo: string; name: string }): Promise<AppLog> {
    return this.#request(
      'GET',
      `/runs/${encodeURIComponent(runId)}/apps/${encodeURIComponent(app.repo)}/${encodeURIComponent(app.name)}/log`,
    )
  }

  simulators(): Promise<SimulatorSlots> {
    return this.#request('GET', '/simulators')
  }

  emulators(): Promise<SimulatorSlots> {
    return this.#request('GET', '/emulators')
  }

  appLog(ref: string, app: { repo: string; name: string }): Promise<AppLog> {
    return this.#request(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/apps/${encodeURIComponent(app.repo)}/${encodeURIComponent(app.name)}/log`,
    )
  }

  async setupLog(ref: string, repo: string): Promise<string> {
    const { text } = await this.#request<{ text: string }>(
      'GET',
      `/tasks/${encodeURIComponent(ref)}/repos/${encodeURIComponent(repo)}/setup-log`,
    )
    return text
  }

  agentAvailability(): Promise<AgentAvailability[]> {
    return this.#request('GET', '/agents/availability')
  }

  changeAgentAvailability(
    input: ChangeAgentAvailabilityRequest,
  ): Promise<ChangeAgentAvailabilityResult> {
    return this.#request('POST', '/agents/availability', input)
  }

  archiveExpiry(days: number): Promise<ArchiveExpiry> {
    return this.#request('GET', `/archive-expiry?days=${encodeURIComponent(String(days))}`)
  }

  chatArchiveExpiry(days: number): Promise<ChatArchiveExpiry> {
    return this.#request('GET', `/chat-archive-expiry?days=${encodeURIComponent(String(days))}`)
  }

  getSettings(): Promise<MachineSettings> {
    return this.#request('GET', '/settings')
  }

  updateSettings(changes: Partial<MachineSettings>): Promise<MachineSettings> {
    return this.#request('PATCH', '/settings', changes)
  }

  setBacklogStarts(starts: SetBacklogStartsRequest): Promise<MachineSettings> {
    return this.#request('PUT', '/backlog-starts', starts)
  }

  getProfile(): Promise<Profile> {
    return this.#request('GET', '/profile')
  }

  getDiagnostics(): Promise<Diagnostics> {
    return this.#request('GET', '/diagnostics')
  }

  getProcessUsage(): Promise<DiagnosticsUsage> {
    return this.#request('GET', '/diagnostics/usage')
  }

  getMemoryUse(): Promise<MemoryUse> {
    return this.#request('GET', '/diagnostics/memory')
  }

  getReport(options: { log?: boolean } = {}): Promise<{ text: string }> {
    return this.#request('GET', `/diagnostics/report${options.log === false ? '?log=0' : ''}`)
  }

  getSlowMoments(): Promise<SlowMoments> {
    return this.#request('GET', '/diagnostics/slow')
  }

  recordProfile(seconds?: number): Promise<ProfileResult> {
    return this.#request('POST', '/diagnostics/profile', seconds === undefined ? {} : { seconds })
  }

  readDaemonLog(): Promise<LogText> {
    return this.#request('GET', '/logs/daemon')
  }

  readRunOutput(id: string): Promise<LogText> {
    return this.#request('GET', `/runs/${encodeURIComponent(id)}/raw`)
  }

  listBanners(): Promise<Banner[]> {
    return this.#request('GET', '/banners')
  }

  dismissBanner(id: string, raisedAt?: string): Promise<Banner> {
    return this.#request(
      'POST',
      `/banners/${encodeURIComponent(id)}/dismiss`,
      raisedAt === undefined ? undefined : { raisedAt },
    )
  }

  actOnBanner(id: string, input?: BannerActionInput): Promise<void> {
    return this.#request('POST', `/banners/${encodeURIComponent(id)}/action`, input)
  }

  agentHealth(): Promise<AgentHealth[]> {
    return this.#request('GET', '/agents/health')
  }

  agentModels(agent: AgentKind): Promise<AgentModels> {
    return this.#request('GET', `/agents/${encodeURIComponent(agent)}/models`)
  }

  apiCost(): Promise<ApiCostReport> {
    return this.#request('GET', '/agents/api-cost')
  }

  checkAgentHealth(): Promise<AgentHealth[]> {
    return this.#request('POST', '/agents/health/check')
  }

  fixAgent(agent: AgentKind): Promise<AgentHealth> {
    return this.#request('POST', `/agents/${encodeURIComponent(agent)}/fix`)
  }

  getIntegrations(): Promise<IntegrationsHealth> {
    return this.#request('GET', '/integrations')
  }

  checkIntegrations(): Promise<IntegrationsHealth> {
    return this.#request('POST', '/integrations/check')
  }

  runFix(input: RunFixRequest): Promise<RunFixResult> {
    return this.#request('POST', '/integrations/fix', input)
  }

  getLinearIntakeChoices(): Promise<LinearIntakeChoices> {
    return this.#request('GET', '/integrations/linear/intake-choices')
  }

  setFactoryLinearIntake(
    factoryId: string,
    scope: LinearIntakeScope | null,
  ): Promise<MachineSettings> {
    return this.#request('PUT', `/factories/${encodeURIComponent(factoryId)}/linear-intake`, {
      scope,
    })
  }

  setFactoryAsanaIntake(
    factoryId: string,
    scope: AsanaIntakeScope | null,
  ): Promise<MachineSettings> {
    return this.#request('PUT', `/factories/${encodeURIComponent(factoryId)}/asana-intake`, {
      scope,
    })
  }

  setFactoryGitHubIntake(
    factoryId: string,
    scope: GitHubIntakeScope | null,
  ): Promise<MachineSettings> {
    return this.#request('PUT', `/factories/${encodeURIComponent(factoryId)}/github-intake`, {
      scope,
    })
  }

  checkFactoryAsanaIntake(factoryId: string): Promise<AsanaIntakeCheck> {
    return this.#request('GET', `/factories/${encodeURIComponent(factoryId)}/asana-intake/check`)
  }

  listAsanaWorkspaces(offset?: string): Promise<AsanaChoicesPage> {
    return this.#request('GET', `/integrations/asana/workspaces${asanaPage(offset)}`)
  }

  listAsanaProjects(workspaceGid: string, offset?: string): Promise<AsanaChoicesPage> {
    return this.#request(
      'GET',
      `/integrations/asana/workspaces/${encodeURIComponent(workspaceGid)}/projects${asanaPage(offset)}`,
    )
  }

  listAsanaSections(projectGid: string, offset?: string): Promise<AsanaChoicesPage> {
    return this.#request(
      'GET',
      `/integrations/asana/projects/${encodeURIComponent(projectGid)}/sections${asanaPage(offset)}`,
    )
  }

  getAsana(): Promise<AsanaStatus> {
    return this.#request('GET', '/integrations/asana')
  }
  configureAsana(input: AsanaConfiguration): Promise<AsanaStatus> {
    return this.#request('PUT', '/integrations/asana/configuration', input)
  }
  connectAsana(): Promise<{ url: string }> {
    return this.#request('POST', '/integrations/asana/connect')
  }
  cancelAsana(): Promise<AsanaStatus> {
    return this.#request('POST', '/integrations/asana/cancel')
  }
  testAsana(): Promise<AsanaStatus> {
    return this.#request('POST', '/integrations/asana/test')
  }
  disconnectAsana(): Promise<AsanaStatus> {
    return this.#request('POST', '/integrations/asana/disconnect')
  }
  removeAsana(): Promise<AsanaStatus> {
    return this.#request('DELETE', '/integrations/asana/configuration')
  }

  getLinear(): Promise<LinearStatus> {
    return this.#request('GET', '/integrations/linear')
  }

  saveLinearKey(input: SaveLinearKeyRequest): Promise<LinearStatus> {
    return this.#request('PUT', '/integrations/linear/key', input)
  }

  testLinear(): Promise<LinearStatus> {
    return this.#request('POST', '/integrations/linear/test')
  }

  removeLinearKey(): Promise<LinearStatus> {
    return this.#request('DELETE', '/integrations/linear/key')
  }

  lookupLinear(url: string): Promise<LinearLookup> {
    return this.#request('POST', '/integrations/linear/lookup', { url })
  }

  linearIssueLinks(identifiers: readonly string[]): Promise<LinearIssueLink[]> {
    return this.#request(
      'GET',
      `/integrations/linear/issue-links?${new URLSearchParams({ ids: identifiers.join(',') })}`,
    )
  }

  allowLinearTeam(factoryId: string, team: string): Promise<MachineSettings> {
    return this.#request('POST', '/integrations/linear/teams', { factoryId, team })
  }

  asanaProjects(): Promise<AsanaProjectList> {
    return this.#request('GET', '/integrations/asana/projects')
  }

  allowAsanaProject(factoryId: string, project: string): Promise<MachineSettings> {
    return this.#request('POST', '/integrations/asana/projects', { factoryId, project })
  }

  forgetAsanaProject(
    factoryId: string,
    project: string,
    list: AsanaProjectListName,
  ): Promise<MachineSettings> {
    return this.#request('POST', '/integrations/asana/projects/remove', {
      factoryId,
      project,
      list,
    })
  }

  getActivity(): Promise<Activity> {
    return this.#request('GET', '/activity')
  }

  updateWork(): Promise<UpdateWork> {
    return this.#request('GET', '/update/work')
  }

  shutdown(request: ShutdownRequest = {}): Promise<void> {
    return this.#request('POST', '/shutdown', request)
  }

  caller(): Promise<CallerInfo> {
    return this.#request('GET', '/caller')
  }

  getCommandLine(): Promise<CommandLineStatus> {
    return this.#request('GET', '/command-line')
  }

  installCommandLine(): Promise<CommandLineStatus> {
    return this.#request('POST', '/command-line/install')
  }

  openApp(): Promise<OpenAppResult> {
    return this.#request('POST', '/app/open')
  }

  checkRepo(input: CheckRepoRequest): Promise<RepoCheck> {
    return this.#request('POST', '/factories/check-repo', input)
  }

  planGitHubRepo(input: GitHubSetupPlanRequest): Promise<GitHubSetupPlan> {
    return this.#request('POST', '/factories/github-setup/plan', input)
  }

  checkGitHubName(input: GitHubNameRequest): Promise<GitHubNameCheck> {
    return this.#request('POST', '/factories/github-setup/name', input)
  }

  runGitHubSetupStep(input: GitHubSetupStepRequest): Promise<GitHubSetupStepResult> {
    return this.#request('POST', '/factories/github-setup/step', input)
  }

  createFactory(input: CreateFactoryRequest): Promise<Factory> {
    return this.#request('POST', '/factories', input)
  }

  setFactoryNotifications(
    factoryId: string,
    change: SetFactoryNotificationsRequest,
  ): Promise<MachineSettings> {
    return this.#request('PUT', `/factories/${encodeURIComponent(factoryId)}/notifications`, change)
  }

  setFactoryPermissions(
    factoryId: string,
    mode: 'auto' | 'bypass',
    confirmBypass = false,
  ): Promise<{ mode: 'auto' | 'bypass' }> {
    return this.#request('PUT', `/factories/${encodeURIComponent(factoryId)}/permissions`, {
      mode,
      confirmBypass,
    })
  }

  factorySettings(
    factoryId: string,
    options: { refresh?: 'background' | 'first' | 'never' } = {},
  ): Promise<FactorySettingsView> {
    const { refresh = 'background' } = options
    const query = refresh === 'background' ? '' : `?refresh=${refresh}`
    return this.#request('GET', `/factories/${encodeURIComponent(factoryId)}/settings${query}`)
  }

  previewFactorySettings(
    factoryId: string,
    changes: FactorySettingsChanges,
  ): Promise<SettingsPreview> {
    return this.#request(
      'POST',
      `/factories/${encodeURIComponent(factoryId)}/settings/preview`,
      changes,
    )
  }

  saveFactorySettings(
    factoryId: string,
    request: SaveSettingsRequest,
  ): Promise<SaveSettingsResult> {
    return this.#request(
      'POST',
      `/factories/${encodeURIComponent(factoryId)}/settings/save`,
      request,
    )
  }

  mergeFactorySettings(
    factoryId: string,
    request: MergeSettingsRequest,
  ): Promise<SaveSettingsResult> {
    return this.#request(
      'POST',
      `/factories/${encodeURIComponent(factoryId)}/settings/merge`,
      request,
    )
  }

  library(): Promise<LibraryView> {
    return this.#request('GET', '/library')
  }

  previewLibrary(changes: LibraryChanges): Promise<LibraryPreview> {
    return this.#request('POST', '/library/preview', changes)
  }

  saveLibrary(request: SaveLibraryRequest): Promise<LibraryView> {
    return this.#request('POST', '/library/save', request)
  }

  drift(): Promise<DriftCounts> {
    return this.#request('GET', '/drift')
  }

  mergeInherited(factoryId: string, stage: AgentStageId): Promise<Task> {
    return this.#request(
      'POST',
      `/factories/${encodeURIComponent(factoryId)}/stages/${encodeURIComponent(stage)}/merge-inherited`,
    )
  }

  tryCheck(factoryId: string, request: CheckTryRequest): Promise<CheckTry> {
    return this.#request('POST', `/factories/${encodeURIComponent(factoryId)}/checks/try`, request)
  }

  checkTryTasks(factoryId: string): Promise<CheckTryTask[]> {
    return this.#request('GET', `/factories/${encodeURIComponent(factoryId)}/checks/try/tasks`)
  }

  stopCheckTry(factoryId: string, name: string): Promise<void> {
    return this.#request('POST', `/factories/${encodeURIComponent(factoryId)}/checks/try/stop`, {
      name,
    })
  }

  checkTryOutput(factoryId: string, name: string): Promise<CheckTryOutput> {
    return this.#request(
      'GET',
      `/factories/${encodeURIComponent(factoryId)}/checks/try/output?name=${encodeURIComponent(name)}`,
    )
  }

  renameFactory(factoryId: string, name: string): Promise<Factory> {
    return this.#request('PUT', `/factories/${encodeURIComponent(factoryId)}/name`, {
      name,
    } satisfies RenameFactoryRequest)
  }

  setFactoryIcon(factoryId: string, icon: FactoryIcon | null): Promise<Factory> {
    return this.#request('PUT', `/factories/${encodeURIComponent(factoryId)}/icon`, {
      icon,
    } satisfies SetFactoryIconRequest)
  }

  setRepoLocalFolder(factoryId: string, repoName: string, path: string): Promise<Factory> {
    return this.#request(
      'PUT',
      `/factories/${encodeURIComponent(factoryId)}/repos/${encodeURIComponent(repoName)}/local-folder`,
      { path },
    )
  }

  clearRepoLocalFolder(factoryId: string, repoName: string): Promise<Factory> {
    return this.#request(
      'DELETE',
      `/factories/${encodeURIComponent(factoryId)}/repos/${encodeURIComponent(repoName)}/local-folder`,
    )
  }

  reorderFactories(factoryIds: string[]): Promise<Factory[]> {
    return this.#request('PUT', '/factories/order', {
      factoryIds,
    } satisfies ReorderFactoriesRequest)
  }

  factoryLayout(): Promise<FactoryLayout> {
    return this.#request('GET', '/factories/layout')
  }

  saveFactoryLayout(layout: FactoryLayout): Promise<FactoryLayout> {
    return this.#request('PUT', '/factories/layout', layout satisfies FactoryLayout)
  }

  guides(): Promise<FactoryGuide[]> {
    return this.#request('GET', '/guides')
  }

  hideGuide(factoryId: string): Promise<FactoryGuide[]> {
    return this.#request('POST', `/factories/${encodeURIComponent(factoryId)}/guide/hide`)
  }

  newSetupTask(factoryId: string): Promise<Task> {
    return this.#request('POST', `/factories/${encodeURIComponent(factoryId)}/setup-task`)
  }

  factoryRemoval(factoryId: string): Promise<FactoryRemoval> {
    return this.#request('GET', `/factories/${encodeURIComponent(factoryId)}/removal`)
  }

  removeFactory(factoryId: string, request: RemoveFactoryRequest): Promise<void> {
    return this.#request('POST', `/factories/${encodeURIComponent(factoryId)}/remove`, request)
  }

  repoRemoval(factoryId: string, repoName: string): Promise<RepoRemoval> {
    return this.#request(
      'GET',
      `/factories/${encodeURIComponent(factoryId)}/repos/${encodeURIComponent(repoName)}/removal`,
    )
  }

  retryClone(factoryId: string): Promise<Factory> {
    return this.#request('POST', `/factories/${encodeURIComponent(factoryId)}/retry-clone`)
  }

  addFactory(input: AddFactoryRequest): Promise<Factory> {
    return this.#request('POST', '/dev/factories', input)
  }

  startDevRun(input: StartDevRunRequest): Promise<Run> {
    return this.#request('POST', '/dev/runs', input)
  }

  getRun(id: string): Promise<RunWithConversation> {
    return this.#request('GET', `/runs/${encodeURIComponent(id)}`)
  }

  getSideChat(id: string): Promise<SideChat | null> {
    return this.#request('GET', `/runs/${encodeURIComponent(id)}/side-chat`)
  }
  openSideChat(id: string): Promise<SideChat> {
    return this.#request('POST', `/runs/${encodeURIComponent(id)}/side-chat`)
  }
  sendSideChat(id: string, text: string): Promise<SideChat> {
    return this.#request('POST', `/runs/${encodeURIComponent(id)}/side-chat/messages`, { text })
  }
  stopSideChat(id: string): Promise<SideChat> {
    return this.#request('POST', `/runs/${encodeURIComponent(id)}/side-chat/stop`)
  }
  retrySideChat(id: string): Promise<SideChat> {
    return this.#request('POST', `/runs/${encodeURIComponent(id)}/side-chat/retry`)
  }

  getRunChat(id: string): Promise<RunChat> {
    return this.#request('GET', `/runs/${encodeURIComponent(id)}/chat`)
  }

  sendRunMessage(
    id: string,
    text: string,
    {
      interrupt = false,
      attachments = [],
    }: { interrupt?: boolean; attachments?: AttachmentRef[] } = {},
  ): Promise<RunMessage> {
    return this.#request('POST', `/runs/${encodeURIComponent(id)}/messages`, {
      text,
      ...(interrupt && { interrupt }),
      ...(attachments.length > 0 && { attachments }),
    })
  }

  interruptRun(id: string): Promise<RunSummary> {
    return this.#request('POST', `/runs/${encodeURIComponent(id)}/interrupt`)
  }

  sendQueuedMessageNow(runId: string, messageId: string): Promise<RunMessage> {
    return this.#request(
      'POST',
      `/runs/${encodeURIComponent(runId)}/messages/${encodeURIComponent(messageId)}/send-now`,
    )
  }

  deleteQueuedMessage(runId: string, messageId: string): Promise<RunMessage> {
    return this.#request(
      'DELETE',
      `/runs/${encodeURIComponent(runId)}/messages/${encodeURIComponent(messageId)}`,
    )
  }

  reachedBoundary(runId: string): Promise<{ delivered: number }> {
    return this.#request('POST', `/runs/${encodeURIComponent(runId)}/boundary`)
  }

  restartRun(id: string): Promise<RunSummary> {
    return this.#request('POST', `/runs/${encodeURIComponent(id)}/restart`)
  }

  stopRun(id: string): Promise<RunSummary> {
    return this.#request('POST', `/runs/${encodeURIComponent(id)}/stop`)
  }

  startSubAgent(ref: string, input: StartSubAgentRequest): Promise<SubAgent> {
    return this.#request('POST', `/tasks/${encodeURIComponent(ref)}/sub-agents`, input)
  }

  waitForSubAgent(id: string, timeoutMs?: number): Promise<SubAgentWait> {
    const query = timeoutMs === undefined ? '' : `?timeoutMs=${Math.round(timeoutMs)}`
    return this.#request('GET', `/sub-agents/${encodeURIComponent(id)}/wait${query}`)
  }

  sendSubAgent(id: string, text: string): Promise<SubAgent> {
    return this.#request('POST', `/sub-agents/${encodeURIComponent(id)}/messages`, { text })
  }

  stopSubAgent(id: string): Promise<SubAgent> {
    return this.#request('POST', `/sub-agents/${encodeURIComponent(id)}/stop`)
  }

  listTaskRuns(ref: string): Promise<RunSummary[]> {
    return this.#request('GET', `/tasks/${encodeURIComponent(ref)}/runs`)
  }

  openRunTab(ref: string, runId: string): Promise<Task> {
    return this.#request(
      'PUT',
      `/tasks/${encodeURIComponent(ref)}/tabs/${encodeURIComponent(runId)}`,
    )
  }

  closeRunTab(ref: string, runId: string): Promise<Task> {
    return this.#request(
      'DELETE',
      `/tasks/${encodeURIComponent(ref)}/tabs/${encodeURIComponent(runId)}`,
    )
  }

  getDataStatus(): Promise<DataStatus> {
    return this.#request('GET', '/data-status')
  }

  getStorage(options: { refresh?: boolean } = {}): Promise<StorageStatus> {
    return this.#request('GET', options.refresh === true ? '/storage?refresh=1' : '/storage')
  }

  storageFolders(): Promise<StorageFolderLocation[]> {
    return this.#request('GET', '/storage/folders')
  }

  changeStorageFolder(change: StorageFolderChange): Promise<void> {
    return this.#request('POST', '/storage/folders', change)
  }

  async storageViewed(): Promise<void> {
    await this.#request('POST', '/storage/viewed')
  }

  removeUnusedClones(): Promise<RemoveClonesResult> {
    return this.#request('POST', '/storage/remove-clones')
  }

  listBackups(): Promise<BackupsSummary> {
    return this.#request('GET', '/backups')
  }

  restoreBackup(input: RestoreBackupRequest): Promise<RestoreBackupResult> {
    return this.#request('POST', '/backups/restore', input)
  }

  async subscribe(
    onEvent: (event: DaemonEvent) => void,
    { app = false, onClose }: { app?: boolean; onClose?: () => void } = {},
  ): Promise<Subscription> {
    const controller = new AbortController()
    const route = app ? '/events?app=1' : '/events'
    const res = await this.#send('GET', route, undefined, controller.signal)
    if (!isOk(res)) throw await requestError(res)
    res.setEncoding('utf8')

    const ready = Promise.withResolvers<void>()
    let opened = false
    let buffer = ''
    res.on('data', (chunk: string) => {
      try {
        buffer = dispatch(buffer + chunk, onEvent, () => {
          opened = true
          ready.resolve()
        })
      } catch (error) {
        ready.reject(error)
        res.destroy()
      }
    })
    res.on('error', () => undefined)
    res.on('close', () => {
      ready.reject(new DaemonUnreachableError('the daemon closed the event stream'))
      if (opened && !controller.signal.aborted) onClose?.()
    })
    await ready.promise

    return { close: () => controller.abort() }
  }

  async #request<T>(method: string, route: string, body?: unknown): Promise<T> {
    return (await this.#json(await this.#send(method, route, body))) as T
  }

  async #json(res: IncomingMessage): Promise<unknown> {
    const text = await readText(res)
    const nonce = sentNonces.get(res)
    if (this.#appKey !== undefined) {
      const given = res.headers[responseMacHeader]
      const expected = responseMac(this.#appKey, nonce ?? '', res.statusCode ?? 0, bodyHash(text))
      if (typeof given !== 'string' || !equalHex(given, expected)) {
        throw new DaemonRequestError(
          res.statusCode ?? 0,
          `the server on port ${this.#info.port} didn’t prove it is Ted’s daemon`,
        )
      }
    }
    if (!isOk(res)) throw errorFrom(res.statusCode ?? 0, text)
    return JSON.parse(text)
  }

  #send(
    method: string,
    route: string,
    body?: unknown,
    signal?: AbortSignal,
    rawHeaders?: Record<string, string>,
    nonce?: string,
  ): Promise<IncomingMessage> {
    const port = this.#info.port
    const sent = nonce ?? newNonce()
    const raw = body instanceof Uint8Array
    const payload =
      body === undefined ? undefined : raw ? (body as Uint8Array) : JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: route,
        method,
        agent: agent(),
        timeout: this.#idleTimeoutMs,
        headers: {
          ...(this.#appKey === undefined
            ? { authorization: `Bearer ${this.#token}` }
            : signRequest(this.#appKey, method, route, payload, sent)),
          ...(payload !== undefined && !raw && { 'content-type': 'application/json' }),
          ...(payload !== undefined && { 'content-length': Buffer.byteLength(payload) }),
          ...rawHeaders,
        },
        ...(signal && { signal }),
      })
      let timedOut: IdleTimeout | undefined
      req.on('response', (res) => {
        sentNonces.set(res, sent)
        timeouts.set(res, () => timedOut)
        resolve(res)
      })
      req.on('timeout', () => {
        timedOut = new IdleTimeout(this.#idleTimeoutMs)
        req.destroy(timedOut)
      })
      req.on('error', (error) => reject(unreachable(error)))
      req.end(payload)
    })
  }
}

class IdleTimeout extends Error {
  readonly ms: number
  constructor(ms: number) {
    super(`no answer for ${ms} ms`)
    this.ms = ms
  }
}

const again = 'Try again in a moment.'

const closedConnectionCodes = ['ECONNRESET', 'EPIPE', 'ECONNABORTED'] as const

function connectionClosed(cause: Untyped): boolean {
  return isObject(cause) && isOneOf(cause.code, closedConnectionCodes)
}

function unreachableMessage(cause: Untyped): string {
  if (cause instanceof IdleTimeout) {
    return `Ted in the background hasn’t answered for ${duration(cause.ms)}. It may be busy or stuck; if this keeps happening, quit Ted and open it again.`
  }
  const code = isObject(cause) ? cause.code : undefined
  if (code === 'ECONNREFUSED') return `Ted in the background isn’t running. ${again}`
  if (isOneOf(code, closedConnectionCodes)) {
    return `Ted in the background closed the connection before it answered. ${again}`
  }
  const detail = isString(code) ? code : cause instanceof Error ? cause.message : ''
  return `Couldn’t reach Ted in the background${detail ? ` (${detail})` : ''}. ${again}`
}

function duration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000
    return minutes === 1 ? '1 minute' : `${minutes} minutes`
  }
  const seconds = Math.round(ms / 1000)
  return seconds === 1 ? '1 second' : `${seconds} seconds`
}

function unreachable(cause: unknown): DaemonUnreachableError {
  return new DaemonUnreachableError(unreachableMessage(cause), { cause })
}

function isOk(res: IncomingMessage): boolean {
  const status = res.statusCode ?? 0
  return status >= 200 && status < 300
}

async function readText(res: IncomingMessage): Promise<string> {
  res.setEncoding('utf8')
  let text = ''
  try {
    for await (const chunk of res) text += chunk
  } catch (error) {
    throw unreachable(timeouts.get(res)?.() ?? error)
  }
  return text
}

function errorFrom(status: number, text: string): DaemonRequestError {
  let error: string | undefined
  try {
    error = (JSON.parse(text) as { error?: string }).error
  } catch {}
  return new DaemonRequestError(status, error ?? `HTTP ${status}`)
}

const sentNonces = new WeakMap<IncomingMessage, string>()
const timeouts = new WeakMap<IncomingMessage, () => IdleTimeout | undefined>()

async function requestError(res: IncomingMessage): Promise<DaemonRequestError> {
  const status = res.statusCode ?? 0
  const payload = await readText(res)
    .then((text) => JSON.parse(text) as { error?: string })
    .catch(() => ({}) as { error?: string })
  return new DaemonRequestError(status, payload.error ?? `HTTP ${status}`)
}
function dispatch(
  buffer: string,
  onEvent: (event: DaemonEvent) => void,
  onReady: () => void,
): string {
  const messages = buffer.split('\n\n')
  const rest = messages.pop() ?? ''
  for (const message of messages) {
    const lines = message.split('\n')
    if (lines.includes('event: ready')) {
      onReady()
      continue
    }
    const data = lines
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice('data: '.length))
      .join('\n')
    if (data !== '') onEvent(JSON.parse(data) as DaemonEvent)
  }
  return rest
}

function factoryQuery(factory: string | undefined): string {
  return factory === undefined ? '' : `?factory=${encodeURIComponent(factory)}`
}

function shellRoute(ref: string, repo: string, rest = '', id?: string): string {
  return `/tasks/${encodeURIComponent(ref)}/repos/${encodeURIComponent(repo)}/shell${id === undefined ? '' : `/panes/${encodeURIComponent(id)}`}${rest}`
}

function messageDraftPath(box: MessageBox): string {
  return `/message-drafts/${box.kind}/${encodeURIComponent(box.id)}`
}
