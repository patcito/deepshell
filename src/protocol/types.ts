/**
 * Exact wire types for the DeepSeek Harness (`dsh`) SDK runtime protocol.
 *
 * Pinned to `deepseek-ai/deepseek-harness` commit `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`
 * (`@deepseek-ai/dsh-sdk-protocol@0.3.0-rc.4`).
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdio (`dsh --profile sdk`).
 */

export type ReasoningEffortId = string
export type SessionId = string
export type SessionSeq = number
export type MessageId = string
export type ToolCallId = string
export type CommandId = string

/** Plain text visible to the end user. */
export interface TextBlock {
  type: "text"
  text: string
}

/** Reasoning / thinking content, distinct from visible text. */
export interface ReasoningBlock {
  type: "reasoning"
  text: string
}

/** A tool invocation requested by the model. */
export interface ToolCallBlock {
  type: "tool-call"
  id: ToolCallId
  name: string
  arguments: string
}

/** Durable raster image reference. */
export interface ImageAttachmentRef {
  attachmentId: string
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"
  width: number
  height: number
  name?: string
}

export interface ImageBlock {
  type: "image"
  attachment: ImageAttachmentRef
  offloaded?: true
}

/** Durable verbatim file reference. */
export interface FileAttachmentRef {
  attachmentId: string
  name: string
  bytes: number
}

export interface FileBlock {
  type: "file"
  attachment: FileAttachmentRef
}

export interface ToolAdditionBlock {
  type: "tool-addition"
  toolName: string
}

export interface ToolRemovalBlock {
  type: "tool-removal"
  toolName: string
}

/** Any content block carried by messages. */
export type ContentBlock =
  | TextBlock
  | ReasoningBlock
  | ImageBlock
  | FileBlock
  | ToolCallBlock
  | ToolAdditionBlock
  | ToolRemovalBlock

/** Inline raster input admitted into the runtime's durable attachment store. */
export interface SdkEncodedImageBlock {
  type: "image"
  data: string
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"
  name?: string
}

/** SDK prompt input: ordinary durable blocks plus inline images awaiting admission. */
export type SdkPromptContentBlock = ContentBlock | SdkEncodedImageBlock

/** Token accounting for one model call (disjoint counts). */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** Serializable provider or transport failure facts. */
export interface LlmFailure {
  readonly message: string
  readonly code: string
  readonly status?: number
  readonly providerRetryAfterMs?: number
  readonly requestId?: string
}

/** Message source metadata. */
export interface MessageSource {
  kind: string
  [key: string]: unknown
}

export interface UserMessage {
  readonly id: MessageId
  readonly role: "user"
  readonly content: readonly ContentBlock[]
  readonly source: MessageSource
}

export interface AssistantMessage {
  readonly id: MessageId
  readonly role: "assistant"
  readonly content: readonly ContentBlock[]
  readonly source: MessageSource & {
    kind: "model"
    provider?: string
    model?: string
  }
}

export interface ToolResultMessage {
  readonly id: MessageId
  readonly role: "tool"
  readonly content: readonly ContentBlock[]
  readonly source: MessageSource & { kind: "tool"; callId: ToolCallId }
  readonly toolCallId: ToolCallId
  readonly isError?: boolean
}

export type TurnEndCancelCause =
  | { readonly kind: "user" }
  | { readonly kind: "parent" }
  | { readonly kind: "hook"; readonly reason: string }
  | { readonly kind: "disposed" }
  | { readonly kind: "legacy" }

export type TurnEndReason =
  | { kind: "completed" }
  | { kind: "aborted"; reason: TurnEndCancelCause }
  | { kind: "blocked" }
  | { kind: "error"; error: LlmFailure }
  | { kind: "max-tokens" }
  | { kind: "interrupted" }
  | { kind: "forked" }
  | { kind: string; [key: string]: unknown }

/** Lossless compact records embedded in durable Assistant attempt events. */
export type AssistantStreamRecord =
  | {
      readonly type: "text-chunks"
      readonly time0: number
      readonly index: number
      readonly dt: readonly number[]
      readonly texts: readonly string[]
    }
  | {
      readonly type: "reasoning-chunks"
      readonly time0: number
      readonly index: number
      readonly dt: readonly number[]
      readonly texts: readonly string[]
    }
  | {
      readonly type: "tool-call-chunks"
      readonly time0: number
      readonly index: number
      readonly dt: readonly number[]
      readonly id: ToolCallId
      readonly name?: string
      readonly args: readonly string[]
    }
  | {
      readonly type: "chunk"
      readonly time: number
      readonly chunk: Record<string, unknown>
    }

/** Expected native command outcome. */
export type CommandResult =
  | {
      readonly kind: "success"
      readonly text?: string
      readonly sourceEventSeq?: SessionSeq
    }
  | {
      readonly kind: "error"
      readonly text: string
    }

export interface CommandExecution {
  readonly commandId: CommandId
  readonly result: CommandResult
}

/** One selectable answer offered to the user in `user-question/ask`. */
export interface AskUserQuestionOption {
  label: string
  description?: string
}

export type AskUserQuestionIntent =
  | {
      kind: "plan-review"
      approve: string
      callId?: ToolCallId
    }
  | {
      kind: "approval"
      approve: string
      reject: string
      remember?: { approve: string; reject: string }
      subject?: { name: string; icon?: string }
      display?: {
        question: { en: string; [locale: string]: string }
        detail?: { en: string; [locale: string]: string }
        approve?: { en: string; [locale: string]: string }
      }
    }

export interface AskUserQuestionItem {
  id: string
  question: string
  detail?: string
  header?: string
  options?: AskUserQuestionOption[]
  multiSelect?: boolean
  intent?: AskUserQuestionIntent
}

export interface AskUserQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export interface AskUserQuestionAnswer {
  answers: AskUserQuestionAnswerItem[]
}

/** Core `SessionEvent` variants streamed inside `session.event` notifications. */
export interface SessionEventEnvelope<T extends string = string, D = unknown> {
  type: T
  seq: SessionSeq
  time: number
  data: D
  ignorable?: true
  surfaceOp?: "append" | { op: "replace"; startSeq: SessionSeq; endSeq: SessionSeq }
  sourceEventSeqs?: SessionSeq[]
}

export type TurnStartEvent = SessionEventEnvelope<"turn/start", { turn: number }>
export type TurnEndEvent = SessionEventEnvelope<"turn/end", { turn: number; reason: TurnEndReason }>
export type StepStartEvent = SessionEventEnvelope<"step/start", { turn: number; step: number }>
export type StepEndEvent = SessionEventEnvelope<"step/end", { turn: number; step: number }>
export type UserMessageEvent = SessionEventEnvelope<"user/message", UserMessage>
export type AssistantMessageEvent = SessionEventEnvelope<
  "assistant/message",
  {
    turn: number
    step: number
    message: AssistantMessage
    stream: AssistantStreamRecord[]
    usage?: TokenUsage
    interrupted?: true
  }
>
export type AssistantAttemptEvent = SessionEventEnvelope<
  "assistant/attempt",
  {
    turn: number
    step: number
    stream: AssistantStreamRecord[]
  }
>
export type ToolCallEvent = SessionEventEnvelope<
  "tool/call",
  {
    turn: number
    step: number
    callId: ToolCallId
    name: string
    arguments: string
  }
>
export type ToolResultEvent = SessionEventEnvelope<
  "tool/result",
  {
    turn: number
    step: number
    message: ToolResultMessage
    error?: { name: string; code: string; reason?: string }
    meta?: unknown
  }
>
export type CommandRunEvent = SessionEventEnvelope<
  "command/run",
  {
    commandId: CommandId
    name: string
    args?: string
    source: { kind: string }
  }
>
export type CommandDoneEvent = SessionEventEnvelope<
  "command/done",
  {
    commandId: CommandId
    kind: "success" | "error"
    text?: string
    sourceEventSeq?: SessionSeq
  }
>
export type SessionTitleEvent = SessionEventEnvelope<"session/title", { title: string }>
export type WorkingDirectoryChangeEvent = SessionEventEnvelope<
  "working-directory/change",
  { cwd: string }
>

/** Forward-compatible catch-all for plugin or future session events. */
export type UnknownSessionEvent = SessionEventEnvelope<string, Record<string, unknown>>

export type SessionEvent =
  | TurnStartEvent
  | TurnEndEvent
  | StepStartEvent
  | StepEndEvent
  | UserMessageEvent
  | AssistantMessageEvent
  | AssistantAttemptEvent
  | ToolCallEvent
  | ToolResultEvent
  | CommandRunEvent
  | CommandDoneEvent
  | SessionTitleEvent
  | WorkingDirectoryChangeEvent
  | UnknownSessionEvent

// ---------------------------------------------------------------------------
// Client -> Server JSON-RPC Requests (`HarnessSdkRequestMap`)
// ---------------------------------------------------------------------------

export interface InitializeParams {
  cwd: string
  approvalRequests?: boolean
  provider: string
  model: string
  reasoningEffort?: ReasoningEffortId
  maxTokens?: number
  capabilities?: { userQuestions?: boolean }
}

export interface InitializeResult {
  serverInfo: { name: string; version: string }
}

export interface SessionPromptParams {
  sessionId: string
  contentBlocks: SdkPromptContentBlock[]
  timeZone?: string
}

export interface SessionPromptResult {
  messageId: string
}

export interface SessionQueryParams {
  sessionId: SessionId
  contentBlocks: SdkPromptContentBlock[]
  timeZone?: string
}

export type SessionQueryResult =
  | ({ kind: "prompt" } & SessionPromptResult)
  | { kind: "command"; execution: CommandExecution }

export interface SessionResumeParams {
  sessionId: string
  permissionMode?: string
}

export interface SessionWaitParams {
  sessionId: string
}

export interface SessionWorkingDirectoryParams {
  sessionId: string
}

export interface SessionWorkingDirectorySetParams extends SessionWorkingDirectoryParams {
  path: string
}

export interface SessionWorkingDirectoryResult {
  cwd: string
}

export interface HarnessSdkRequestMap {
  initialize: { params: InitializeParams; result: InitializeResult }
  "session/prompt": { params: SessionPromptParams; result: SessionPromptResult }
  "session/query": { params: SessionQueryParams; result: SessionQueryResult }
  "session/resume": { params: SessionResumeParams; result: Record<string, never> }
  "session/wait": { params: SessionWaitParams; result: Record<string, never> }
  "session/working-directory/get": {
    params: SessionWorkingDirectoryParams
    result: SessionWorkingDirectoryResult
  }
  "session/working-directory/set": {
    params: SessionWorkingDirectorySetParams
    result: SessionWorkingDirectoryResult
  }
  shutdown: { params: undefined; result: Record<string, never> }
}

// ---------------------------------------------------------------------------
// Server -> Client JSON-RPC Notifications (`HarnessSdkNotificationMap`)
// ---------------------------------------------------------------------------

export type SdkRunStatus = "ok" | "error"
export type SubagentStopReason = string

export interface SessionEventNotification {
  sessionId: string
  event: SessionEvent
}

export interface SessionStatusNotification {
  sessionId: string
  status: "idle" | "running"
}

export interface SessionQueryCompletedNotification {
  sessionId: SessionId
  commandId: CommandId
  finalResponse: string
  finishReason: string
}

export interface SubagentStartedNotification {
  parentSessionId: string
  childSessionId: string
}

export interface SubagentFinishedNotification {
  provider: string
  agentId: string
  parentSessionId: string
  childSessionId: string
  status: SdkRunStatus
  stopReason: SubagentStopReason
  lastAssistantMessage?: ContentBlock[]
}

export interface SdkUserQuestionCancelled {
  requestId: string
  sessionId: string
}

export interface HarnessSdkNotificationMap {
  "user-question.cancelled": SdkUserQuestionCancelled
  "session.event": SessionEventNotification
  "session.status": SessionStatusNotification
  "session.query.completed": SessionQueryCompletedNotification
  "subagent.started": SubagentStartedNotification
  "subagent.finished": SubagentFinishedNotification
}

export type HarnessNotification = {
  [K in keyof HarnessSdkNotificationMap]: {
    method: K
    params: HarnessSdkNotificationMap[K]
  }
}[keyof HarnessSdkNotificationMap]

// ---------------------------------------------------------------------------
// Server -> Client Interactive JSON-RPC Requests
// ---------------------------------------------------------------------------

export interface ApprovalRequestParams {
  sessionId: string
  toolName: string
  callId?: string
  reason?: string
}

export type ApprovalOutcome = "allowed-once" | "rejected" | "cancelled"

export interface ApprovalRequestResult {
  outcome: ApprovalOutcome
}

export interface SdkUserQuestionRequest {
  requestId: string
  sessionId: string
  questions: AskUserQuestionItem[]
}

export type SdkUserQuestionAnswer = AskUserQuestionAnswer
export type SdkUserQuestionResult = SdkUserQuestionAnswer | { cancelled: true }

export interface HarnessSdkClientRequestMap {
  "approval/request": { params: ApprovalRequestParams; result: ApprovalRequestResult }
  "user-question/ask": { params: SdkUserQuestionRequest; result: SdkUserQuestionResult }
}
