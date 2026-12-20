import type { PendingAttachment } from "../input/index.ts"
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
export type PermissionMode = "workspace-write" | "read-only" | "danger-full-access"

export type LoginDialogState =
  | { readonly open: false }
  | {
      readonly open: true
      readonly step: "menu" | "api-key" | "oauth-waiting"
      readonly accountSignedIn: boolean
      readonly apiKeyConfigured: boolean
      readonly apiKeySource: "credentials" | "env" | "none"
      readonly authorizeUrl?: string
      readonly error?: string
    }

export type DrawerKind =
  | "plugins"
  | "mcp"
  | "sessions"
  | "workspaces"
  | "models"
  | "modes"
  | "help"

export interface BelowPromptDrawerItem {
  readonly value: string
  readonly label: string
  readonly detail?: string
  readonly status?: "active" | "enabled" | "disabled" | "muted"
}

export interface BelowPromptDrawer {
  readonly kind: DrawerKind
  readonly title: string
  readonly subtitle?: string
  readonly items: readonly BelowPromptDrawerItem[]
  readonly filter: string
  readonly selectedIndex: number
  readonly emptyMessage?: string
  readonly hint?: string
}

export interface TuiState {
  readonly connection: ConnectionState
  readonly serverInfo: InitializeResult["serverInfo"] | null
  readonly provider: string
  readonly model: string
  readonly cwd: string
  readonly mock: boolean
  readonly connectionMode: string
  readonly permissionMode: PermissionMode
  readonly planMode: boolean
  readonly sessionId: string
  readonly sessionStatus: "idle" | "running"
  readonly sessions: readonly SessionSummary[]
  readonly entries: readonly TranscriptEntry[]
  readonly tokens: TokenTotals
  readonly turnStartedAtMs: number | null
  readonly activeTurnOutputTokens: number
  readonly lastTurnDurationMs: number | null
  readonly lastTokPerSec: number | null
  readonly showThinking: boolean
  readonly showTools: boolean
  readonly pendingApprovals: readonly PendingApproval[]
  readonly pendingQuestions: readonly SdkUserQuestionRequest[]
  readonly sessionsDialogOpen: boolean
  readonly modeDialogOpen: boolean
  readonly modelDialogOpen: boolean
  readonly loginDialog: LoginDialogState
  readonly drawer: BelowPromptDrawer | null
  readonly pendingAttachments: readonly PendingAttachment[]
  readonly inputHistory: readonly string[]
  readonly draft: string
  readonly statusMessage: string | null
  readonly lastError: string | null
}

export type TuiAction =
  | { type: "connected"; serverInfo: InitializeResult["serverInfo"] }
  | { type: "connection_error"; message: string }
  | { type: "runtime_exited"; message: string }
  | { type: "set_draft"; value: string }
  | { type: "record_history"; value: string }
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
  | { type: "set_mode_dialog"; open: boolean }
  | { type: "set_model_dialog"; open: boolean }
  | { type: "set_login_dialog"; dialog: LoginDialogState }
  | { type: "set_drawer"; drawer: BelowPromptDrawer | null }
  | { type: "drawer_set_filter"; filter: string }
  | { type: "drawer_move"; delta: -1 | 1 }
  | { type: "drawer_update_items"; items: readonly BelowPromptDrawerItem[]; subtitle?: string }
  | { type: "add_attachments"; attachments: readonly PendingAttachment[] }
  | { type: "remove_attachment"; index: number }
  | { type: "clear_attachments" }
  | { type: "set_permission_mode"; mode: PermissionMode }
  | { type: "set_plan_mode"; active: boolean }
  | { type: "set_model"; provider: string; model: string }
  | { type: "set_cwd"; cwd: string }
  | { type: "system_notice"; level: "info" | "warn" | "error"; text: string; time?: number }
  | { type: "set_status_message"; message: string | null }

export type LocalSlashCommand =
  | { kind: "help" }
  | { kind: "login"; target?: "account" | "api-key" }
  | { kind: "new" }
  | { kind: "sessions"; listOnly?: boolean }
  | {
      kind: "workspace"
      action: "list" | "add" | "remove" | "switch"
      target?: string
      title?: string
    }
  | { kind: "attach"; path?: string }
  | { kind: "detach"; index?: number }
  | { kind: "mode"; target?: string }
  | { kind: "permission"; target?: string }
  | { kind: "model"; target?: string }
  | { kind: "plugin"; args?: string }
  | { kind: "mcp"; args?: string }
  | { kind: "stop" }
  | { kind: "toggle-thinking" }
  | { kind: "toggle-tools" }
  | { kind: "clear" }
  | { kind: "cwd"; path?: string }
  | { kind: "quit" }
