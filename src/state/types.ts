import type {
  ApprovalOutcome,
  ApprovalRequestParams,
  HarnessNotification,
  InitializeResult,
  SdkUserQuestionRequest,
  SdkUserQuestionResult,
} from "../protocol/index.ts"

export type ToolCallStatus = "running" | "done" | "error"

export interface ToolCallCard {
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly status: ToolCallStatus
  readonly output?: string
  readonly errorMessage?: string
}

export type TranscriptEntry =
  | {
      readonly kind: "user"
      readonly id: string
      readonly text: string
      readonly time: number
    }
  | {
      readonly kind: "assistant"
      readonly id: string
      readonly reasoning: string
      readonly text: string
      readonly interrupted?: boolean
      readonly model?: string
      readonly time: number
    }
  | {
      readonly kind: "tool"
      readonly id: string
      readonly call: ToolCallCard
      readonly time: number
    }
  | {
      readonly kind: "subagent"
      readonly id: string
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly status: "running" | "ok" | "error"
      readonly stopReason?: string
      readonly summary?: string
      readonly time: number
    }
  | {
      readonly kind: "system"
      readonly id: string
      readonly level: "info" | "warn" | "error"
      readonly text: string
      readonly time: number
    }

export interface PendingApproval extends ApprovalRequestParams {
  readonly id: string
}

export interface SessionSummary {
  readonly id: string
  readonly title?: string
  readonly cwd: string
  readonly createdAt: number
  readonly turnCount: number
}

export interface TokenTotals {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly reasoning: number
  readonly total: number
}

export type ConnectionState = "connecting" | "ready" | "error" | "closed"

export interface TuiState {
  readonly connection: ConnectionState
  readonly serverInfo: InitializeResult["serverInfo"] | null
  readonly provider: string
  readonly model: string
  readonly cwd: string
  readonly mock: boolean
  readonly connectionMode: string
  readonly sessionId: string
  readonly sessionStatus: "idle" | "running"
  readonly sessions: readonly SessionSummary[]
  readonly entries: readonly TranscriptEntry[]
  readonly tokens: TokenTotals
  readonly showThinking: boolean
  readonly showTools: boolean
  readonly pendingApprovals: readonly PendingApproval[]
  readonly pendingQuestions: readonly SdkUserQuestionRequest[]
  readonly sessionsDialogOpen: boolean
  readonly draft: string
  readonly statusMessage: string | null
  readonly lastError: string | null
}

export type TuiAction =
  | { type: "connected"; serverInfo: InitializeResult["serverInfo"] }
  | { type: "connection_error"; message: string }
  | { type: "runtime_exited"; message: string }
  | { type: "set_draft"; value: string }
  | { type: "user_submitted"; id: string; text: string; time?: number }
  | { type: "notification"; notification: HarnessNotification }
  | { type: "approval_requested"; approval: PendingApproval }
  | { type: "approval_resolved"; id: string; outcome: ApprovalOutcome }
  | { type: "question_requested"; question: SdkUserQuestionRequest }
  | { type: "question_resolved"; requestId: string; result: SdkUserQuestionResult }
  | { type: "question_cancelled"; requestId: string }
  | { type: "toggle_thinking" }
  | { type: "toggle_tools" }
  | { type: "clear_transcript" }
  | { type: "new_session"; sessionId: string; cwd?: string }
  | { type: "switch_session"; sessionId: string }
  | { type: "set_sessions_dialog"; open: boolean }
  | { type: "set_cwd"; cwd: string }
  | { type: "system_notice"; level: "info" | "warn" | "error"; text: string; time?: number }
  | { type: "set_status_message"; message: string | null }

export type LocalSlashCommand =
  | { kind: "help" }
  | { kind: "new" }
  | { kind: "sessions" }
  | { kind: "toggle-thinking" }
  | { kind: "toggle-tools" }
  | { kind: "clear" }
  | { kind: "cwd"; path?: string }
  | { kind: "quit" }
