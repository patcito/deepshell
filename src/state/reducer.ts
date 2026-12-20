import { randomUUID } from "node:crypto"
import type { ContentBlock, SessionEvent, TokenUsage } from "../protocol/index.ts"
import { formatHelpMarkdown } from "./commands.ts"
import type {
  BelowPromptDrawer,
  BelowPromptDrawerItem,
  LocalSlashCommand,
  PermissionMode,
  SessionSummary,
  TokenTotals,
  TranscriptEntry,
  TuiAction,
  TuiState,
} from "./types.ts"

/** Case-insensitive filter across item label, detail, and value. */
export function filterDrawerItems(drawer: BelowPromptDrawer): readonly BelowPromptDrawerItem[] {
  const q = drawer.filter.trim().toLowerCase()
  if (!q) return drawer.items
  return drawer.items.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.value.toLowerCase().includes(q) ||
      (item.detail?.toLowerCase().includes(q) ?? false),
  )
}

export interface InitialStateOptions {
  sessionId: string
  cwd: string
  provider: string
  model: string
  mock: boolean
  connectionMode?: string
}

export function createInitialState(options: InitialStateOptions): TuiState {
  const now = Date.now()
  return {
    connection: "connecting",
    serverInfo: null,
    provider: options.provider,
    model: options.model,
    cwd: options.cwd,
    mock: options.mock,
    connectionMode: options.connectionMode ?? (options.mock ? "mock" : "sdk-stdio"),
    permissionMode: "workspace-write",
    planMode: false,
    sessionId: options.sessionId,
    sessionStatus: "idle",
    sessions: [
      {
        id: options.sessionId,
        cwd: options.cwd,
        createdAt: now,
        turnCount: 0,
      },
    ],
    entries: [],
    tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0, total: 0 },
    turnStartedAtMs: null,
    activeTurnOutputTokens: 0,
    lastTurnDurationMs: null,
    lastTokPerSec: null,
    showThinking: true,
    showTools: true,
    pendingApprovals: [],
    pendingQuestions: [],
    sessionsDialogOpen: false,
    modeDialogOpen: false,
    modelDialogOpen: false,
    loginDialog: { open: false },
    drawer: null,
    pendingAttachments: [],
    inputHistory: [],
    draft: "",
    statusMessage: null,
    lastError: null,
  }
}

export const HELP_TEXT = formatHelpMarkdown()

/**
 * Parse TUI-local slash commands. Returns `null` if the input should be sent
 * directly to `dsh` via `session/query` (including `/permission`, `/plan`,
 * `/compact`, `/goal`, `/btw`, and any custom plugin commands).
 */
export function parseLocalSlashCommand(raw: string): LocalSlashCommand | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("/")) return null
  const [cmd, ...rest] = trimmed.split(/\s+/)
  const arg = rest.join(" ").trim()
  switch (cmd?.toLowerCase()) {
    case "/help":
      return { kind: "help" }
    case "/login": {
      const lower = arg.toLowerCase()
      if (lower === "account" || lower === "oauth" || lower === "sub" || lower === "google") {
        return { kind: "login", target: "account" }
      }
      if (lower === "api-key" || lower === "apikey" || lower === "key") {
        return { kind: "login", target: "api-key" }
      }
      return { kind: "login" }
    }
    case "/new":
      return { kind: "new" }
    case "/sessions":
    case "/session":
      return arg.toLowerCase() === "list"
        ? { kind: "sessions", listOnly: true }
        : { kind: "sessions" }
    case "/workspace":
    case "/workspaces": {
      if (!arg || arg.toLowerCase() === "list") {
        return { kind: "workspace", action: "list" }
      }
      const subParts = arg.split(/\s+/)
      const sub = subParts[0]?.toLowerCase()
      if (sub === "add" && subParts.length >= 2) {
        const target = subParts[1]!
        const title = subParts.slice(2).join(" ").trim()
        return { kind: "workspace", action: "add", target, ...(title ? { title } : {}) }
      }
      if ((sub === "remove" || sub === "rm" || sub === "delete") && subParts.length >= 2) {
        return { kind: "workspace", action: "remove", target: subParts.slice(1).join(" ").trim() }
      }
      return { kind: "workspace", action: "switch", target: arg }
    }
    case "/attach":
      return { kind: "attach", ...(arg ? { path: arg } : {}) }
    case "/detach": {
      if (arg) {
        const parsed = Number.parseInt(arg, 10)
        if (Number.isSafeInteger(parsed) && parsed >= 1) {
          return { kind: "detach", index: parsed }
        }
      }
      return { kind: "detach" }
    }
    case "/mode":
      return { kind: "mode", ...(arg ? { target: arg } : {}) }
    case "/permission":
    case "/permissions":
      return { kind: "permission", ...(arg ? { target: arg } : {}) }
    case "/model":
      return { kind: "model", ...(arg ? { target: arg } : {}) }
    case "/plugin":
    case "/plugins":
      return { kind: "plugin", ...(arg ? { args: arg } : {}) }
    case "/mcp":
      return { kind: "mcp", ...(arg ? { args: arg } : {}) }
    case "/stop":
    case "/cancel":
      return { kind: "stop" }
    case "/toggle-thinking":
    case "/thinking":
      return { kind: "toggle-thinking" }
    case "/toggle-tools":
    case "/tools":
      return { kind: "toggle-tools" }
    case "/clear":
      return { kind: "clear" }
    case "/cwd":
      return { kind: "cwd", ...(arg ? { path: arg } : {}) }
    case "/quit":
    case "/exit":
      return { kind: "quit" }
    default:
      return null
  }
}

function stripSystemReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").trim()
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n")
}

function extractReasoningFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b): b is { type: "reasoning"; text: string } => b.type === "reasoning")
    .map((b) => b.text)
    .join("\n")
}

function addTokenUsage(prev: TokenTotals, usage: TokenUsage | undefined): TokenTotals {
  if (!usage) return prev
  const input = prev.input + (usage.inputTokens ?? 0)
  const output = prev.output + (usage.outputTokens ?? 0)
  const cacheRead = prev.cacheRead + (usage.cacheReadTokens ?? 0)
  const reasoning = prev.reasoning + (usage.reasoningTokens ?? 0)
  const stepTotal = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
  return {
    input,
    output,
    cacheRead,
    reasoning,
    total: prev.total + stepTotal,
  }
}

function bumpSessionTurn(sessions: readonly SessionSummary[], sessionId: string): readonly SessionSummary[] {
  return sessions.map((s) => (s.id === sessionId ? { ...s, turnCount: s.turnCount + 1 } : s))
}

function setSessionTitle(
  sessions: readonly SessionSummary[],
  sessionId: string,
  title: string,
): readonly SessionSummary[] {
  return sessions.map((s) => (s.id === sessionId ? { ...s, title } : s))
}

function makeSystemEntry(
  level: "info" | "warn" | "error",
  text: string,
  time = Date.now(),
): TranscriptEntry {
  return {
    kind: "system",
    id: `sys_${randomUUID().slice(0, 8)}`,
    level,
    text,
    time,
  }
}

function reduceSessionEvent(state: TuiState, sessionId: string, event: SessionEvent): TuiState {
  if (sessionId !== state.sessionId) {
    return state
  }

  switch (event.type) {
    case "turn/start": {
      return {
        ...state,
        sessionStatus: "running",
        turnStartedAtMs: event.time,
        activeTurnOutputTokens: 0,
        sessions: bumpSessionTurn(state.sessions, sessionId),
      }
    }

    case "turn/end": {
      const reason = (event.data as { reason?: { kind?: string; error?: { message?: string } } })?.reason
      const entries = [...state.entries]
      if (reason?.kind === "error") {
        const msg = reason.error?.message ?? "Turn failed with an unknown error"
        entries.push(makeSystemEntry("error", `Turn error: ${msg}`, event.time))
      } else if (reason?.kind === "aborted") {
        entries.push(makeSystemEntry("warn", "Turn aborted.", event.time))
      } else if (reason?.kind === "max-tokens") {
        entries.push(makeSystemEntry("warn", "Turn reached max output tokens.", event.time))
      }
      const durationMs =
        state.turnStartedAtMs !== null
          ? Math.max(1, event.time - state.turnStartedAtMs)
          : state.lastTurnDurationMs
      const tokPerSec =
        durationMs !== null && state.activeTurnOutputTokens > 0
          ? Number(((state.activeTurnOutputTokens / durationMs) * 1000).toFixed(1))
          : state.lastTokPerSec
      return {
        ...state,
        entries,
        turnStartedAtMs: null,
        lastTurnDurationMs: durationMs,
        lastTokPerSec: tokPerSec,
      }
    }

    case "user/message": {
      const msg = event.data as {
        id?: string
        content?: readonly ContentBlock[]
        source?: { kind?: string }
      }
      const rawText = Array.isArray(msg?.content) ? extractTextFromBlocks(msg.content) : ""
      const text = stripSystemReminders(rawText)
      if (!text) return state
      // Skip synthetic harness-injected context messages (file notices, reminders, etc.)
      const sourceKind = msg?.source?.kind
      if (sourceKind !== undefined && sourceKind !== "user" && sourceKind !== "sdk-user") {
        return state
      }
      // Avoid duplicating a user message we already optimistically appended on submit.
      const lastUser = [...state.entries].reverse().find((e) => e.kind === "user")
      if (lastUser && lastUser.kind === "user" && lastUser.text === text) {
        return state
      }
      return {
        ...state,
        entries: [
          ...state.entries,
          {
            kind: "user",
            id: msg.id ?? `usr_${event.seq}`,
            text,
            time: event.time,
          },
        ],
      }
    }

    case "tool/call": {
      const data = event.data as { callId: string; name: string; arguments: string }
      if (!data?.callId || !data?.name) return state
      const existingIdx = state.entries.findIndex(
        (e) => e.kind === "tool" && e.call.callId === data.callId,
      )
      if (existingIdx >= 0) return state
      return {
        ...state,
        entries: [
          ...state.entries,
          {
            kind: "tool",
            id: `tool_${data.callId}`,
            call: {
              callId: data.callId,
              name: data.name,
              arguments: data.arguments ?? "",
              status: "running",
            },
            time: event.time,
          },
        ],
      }
    }

    case "tool/result": {
      const data = event.data as {
        message?: {
          toolCallId?: string
          isError?: boolean
          content?: readonly ContentBlock[]
        }
        error?: { name?: string; code?: string; reason?: string }
      }
      const callId = data?.message?.toolCallId
      if (!callId) return state
      const output = Array.isArray(data.message?.content)
        ? extractTextFromBlocks(data.message.content)
        : ""
      const isError = data.message?.isError === true || data.error !== undefined
      const errorMessage = data.error?.reason ?? data.error?.name

      let matched = false
      const entries = state.entries.map((entry) => {
        if (entry.kind === "tool" && entry.call.callId === callId) {
          matched = true
          return {
            ...entry,
            call: {
              ...entry.call,
              status: isError ? ("error" as const) : ("done" as const),
              output,
              ...(errorMessage ? { errorMessage } : {}),
            },
          }
        }
        return entry
      })

      if (!matched) {
        entries.push({
          kind: "tool",
          id: `tool_${callId}`,
          call: {
            callId,
            name: "tool",
            arguments: "",
            status: isError ? "error" : "done",
            output,
            ...(errorMessage ? { errorMessage } : {}),
          },
          time: event.time,
        })
      }

      return { ...state, entries }
    }

    case "assistant/message": {
      const data = event.data as {
        message?: {
          id?: string
          content?: readonly ContentBlock[]
          source?: { model?: string }
        }
        usage?: TokenUsage
        interrupted?: true
      }
      const content = Array.isArray(data?.message?.content) ? data.message.content : []
      const text = extractTextFromBlocks(content)
      const reasoning = extractReasoningFromBlocks(content)
      const tokens = addTokenUsage(state.tokens, data?.usage)
      const activeTurnOutputTokens =
        state.activeTurnOutputTokens + (data?.usage?.outputTokens ?? 0)
      if (!text && !reasoning) {
        return { ...state, tokens, activeTurnOutputTokens }
      }
      return {
        ...state,
        tokens,
        activeTurnOutputTokens,
        entries: [
          ...state.entries,
          {
            kind: "assistant",
            id: data?.message?.id ?? `asst_${event.seq}`,
            reasoning,
            text,
            ...(data?.interrupted ? { interrupted: true } : {}),
            ...(data?.message?.source?.model ? { model: data.message.source.model } : {}),
            time: event.time,
          },
        ],
      }
    }

    case "command/done": {
      const data = event.data as { kind?: "success" | "error"; text?: string }
      if (!data?.text) return state
      return {
        ...state,
        entries: [
          ...state.entries,
          makeSystemEntry(data.kind === "error" ? "error" : "info", data.text, event.time),
        ],
      }
    }

    case "session/title": {
      const data = event.data as { title?: string }
      if (typeof data?.title !== "string" || !data.title) return state
      return {
        ...state,
        sessions: setSessionTitle(state.sessions, sessionId, data.title),
      }
    }

    case "working-directory/change": {
      const data = event.data as { cwd?: string }
      if (typeof data?.cwd !== "string" || !data.cwd) return state
      return { ...state, cwd: data.cwd }
    }

    case "plan/mode": {
      const data = event.data as { active?: boolean }
      if (typeof data?.active !== "boolean") return state
      return {
        ...state,
        planMode: data.active,
        statusMessage: data.active ? "Plan mode active" : "Exited plan mode",
      }
    }

    case "permission/preset":
    case "sandbox/mode": {
      const data = event.data as { preset?: string; mode?: string }
      const next = data?.preset ?? data?.mode
      if (next === "read-only" || next === "workspace-write" || next === "danger-full-access") {
        return {
          ...state,
          permissionMode: next,
          statusMessage: `Permission mode: ${next}`,
        }
      }
      return state
    }

    default:
      return state
  }
}

export function reduceState(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case "connected":
      return {
        ...state,
        connection: "ready",
        serverInfo: action.serverInfo,
        lastError: null,
        statusMessage: `Connected to ${action.serverInfo.name} v${action.serverInfo.version}`,
      }

    case "connection_error":
      return {
        ...state,
        connection: "error",
        lastError: action.message,
        entries: [...state.entries, makeSystemEntry("error", action.message)],
      }

    case "runtime_exited":
      return {
        ...state,
        connection: "closed",
        sessionStatus: "idle",
        lastError: action.message,
        entries: [...state.entries, makeSystemEntry("warn", action.message)],
      }

    case "set_draft":
      return { ...state, draft: action.value }

    case "record_history": {
      const val = action.value.trim()
      if (!val) return state
      if (state.inputHistory[state.inputHistory.length - 1] === val) return state
      const next = [...state.inputHistory, val]
      return {
        ...state,
        inputHistory: next.length > 200 ? next.slice(next.length - 200) : next,
      }
    }

    case "user_submitted": {
      const val = action.text.trim()
      const nextHistory =
        val && state.inputHistory[state.inputHistory.length - 1] !== val
          ? [...state.inputHistory, val].slice(-200)
          : state.inputHistory
      return {
        ...state,
        draft: "",
        drawer: null,
        pendingAttachments: [],
        inputHistory: nextHistory,
        entries: [
          ...state.entries,
          {
            kind: "user",
            id: action.id,
            text: action.text,
            time: action.time ?? Date.now(),
          },
        ],
      }
    }

    case "notification": {
      const { notification } = action
      switch (notification.method) {
        case "session.status":
          if (notification.params.sessionId !== state.sessionId) return state
          return { ...state, sessionStatus: notification.params.status }

        case "session.event":
          return reduceSessionEvent(state, notification.params.sessionId, notification.params.event)

        case "session.query.completed": {
          if (notification.params.sessionId !== state.sessionId) return state
          const finalResp = notification.params.finalResponse?.trim()
          if (!finalResp) return state
          return {
            ...state,
            entries: [...state.entries, makeSystemEntry("info", finalResp)],
          }
        }

        case "subagent.started": {
          if (notification.params.parentSessionId !== state.sessionId) return state
          return {
            ...state,
            entries: [
              ...state.entries,
              {
                kind: "subagent",
                id: `sub_${notification.params.childSessionId}`,
                parentSessionId: notification.params.parentSessionId,
                childSessionId: notification.params.childSessionId,
                status: "running",
                time: Date.now(),
              },
            ],
          }
        }

        case "subagent.finished": {
          if (notification.params.parentSessionId !== state.sessionId) return state
          const summary = Array.isArray(notification.params.lastAssistantMessage)
            ? extractTextFromBlocks(notification.params.lastAssistantMessage)
            : undefined
          let updated = false
          const entries = state.entries.map((entry) => {
            if (
              entry.kind === "subagent" &&
              entry.childSessionId === notification.params.childSessionId
            ) {
              updated = true
              return {
                ...entry,
                status: notification.params.status,
                stopReason: notification.params.stopReason,
                ...(summary ? { summary } : {}),
              }
            }
            return entry
          })
          if (!updated) {
            entries.push({
              kind: "subagent",
              id: `sub_${notification.params.childSessionId}`,
              parentSessionId: notification.params.parentSessionId,
              childSessionId: notification.params.childSessionId,
              status: notification.params.status,
              stopReason: notification.params.stopReason,
              ...(summary ? { summary } : {}),
              time: Date.now(),
            })
          }
          return { ...state, entries }
        }

        case "user-question.cancelled":
          return {
            ...state,
            pendingQuestions: state.pendingQuestions.filter(
              (q) => q.requestId !== notification.params.requestId,
            ),
          }

        default:
          return state
      }
    }

    case "approval_requested":
      return {
        ...state,
        pendingApprovals: [...state.pendingApprovals, action.approval],
      }

    case "approval_resolved": {
      const target = state.pendingApprovals.find((a) => a.id === action.id)
      const remaining = state.pendingApprovals.filter((a) => a.id !== action.id)
      const notice = target
        ? makeSystemEntry(
            action.outcome === "allowed-once" ? "info" : "warn",
            `Approval for ${target.toolName}: ${action.outcome}`,
          )
        : null
      return {
        ...state,
        pendingApprovals: remaining,
        entries: notice ? [...state.entries, notice] : state.entries,
      }
    }

    case "question_requested":
      return {
        ...state,
        pendingQuestions: [...state.pendingQuestions, action.question],
      }

    case "question_resolved":
    case "question_cancelled":
      return {
        ...state,
        pendingQuestions: state.pendingQuestions.filter((q) => q.requestId !== action.requestId),
      }

    case "toggle_thinking":
      return {
        ...state,
        showThinking: !state.showThinking,
        statusMessage: !state.showThinking ? "Reasoning blocks visible" : "Reasoning blocks hidden",
      }

    case "toggle_tools":
      return {
        ...state,
        showTools: !state.showTools,
        statusMessage: !state.showTools ? "Tool call cards visible" : "Tool call cards hidden",
      }

    case "clear_transcript":
      return {
        ...state,
        entries: [],
        statusMessage: "Transcript cleared",
      }

    case "new_session": {
      const cwd = action.cwd ?? state.cwd
      const exists = state.sessions.some((s) => s.id === action.sessionId)
      const sessions: readonly SessionSummary[] = exists
        ? state.sessions
        : [
            ...state.sessions,
            { id: action.sessionId, cwd, createdAt: Date.now(), turnCount: 0 },
          ]
      return {
        ...state,
        sessionId: action.sessionId,
        sessionStatus: "idle",
        cwd,
        sessions,
        entries: [],
        tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0, total: 0 },
        sessionsDialogOpen: false,
        statusMessage: `Started session ${action.sessionId}`,
      }
    }

    case "switch_session": {
      const target = state.sessions.find((s) => s.id === action.sessionId)
      return {
        ...state,
        sessionId: action.sessionId,
        sessionStatus: "idle",
        cwd: target?.cwd ?? state.cwd,
        entries: [],
        sessionsDialogOpen: false,
        statusMessage: `Switched to session ${action.sessionId}`,
      }
    }

    case "set_sessions_dialog":
      return { ...state, sessionsDialogOpen: action.open }

    case "set_mode_dialog":
      return { ...state, modeDialogOpen: action.open }

    case "set_model_dialog":
      return { ...state, modelDialogOpen: action.open }

    case "set_login_dialog":
      return { ...state, loginDialog: action.dialog }

    case "set_drawer":
      return { ...state, drawer: action.drawer }

    case "drawer_set_filter": {
      if (!state.drawer) return state
      return {
        ...state,
        drawer: {
          ...state.drawer,
          filter: action.filter,
          selectedIndex: 0,
        },
      }
    }

    case "drawer_move": {
      if (!state.drawer) return state
      const filtered = filterDrawerItems(state.drawer)
      if (filtered.length === 0) return state
      const nextIdx = (state.drawer.selectedIndex + action.delta + filtered.length) % filtered.length
      return {
        ...state,
        drawer: {
          ...state.drawer,
          selectedIndex: nextIdx,
        },
      }
    }

    case "drawer_update_items": {
      if (!state.drawer) return state
      const nextDrawer: BelowPromptDrawer = {
        ...state.drawer,
        items: action.items,
        ...(action.subtitle !== undefined ? { subtitle: action.subtitle } : {}),
      }
      const filtered = filterDrawerItems(nextDrawer)
      const clampedIndex =
        filtered.length === 0 ? 0 : Math.min(state.drawer.selectedIndex, filtered.length - 1)
      return {
        ...state,
        drawer: {
          ...nextDrawer,
          selectedIndex: clampedIndex,
        },
      }
    }

    case "add_attachments": {
      if (action.attachments.length === 0) return state
      const next = [...state.pendingAttachments, ...action.attachments]
      return {
        ...state,
        pendingAttachments: next,
        statusMessage: `Attached ${action.attachments.map((a) => a.name).join(", ")} (${next.length} total)`,
      }
    }

    case "remove_attachment": {
      const idx = action.index - 1
      if (idx < 0 || idx >= state.pendingAttachments.length) {
        return {
          ...state,
          statusMessage: `No attachment #${action.index} (have ${state.pendingAttachments.length})`,
        }
      }
      const removed = state.pendingAttachments[idx]!
      const next = state.pendingAttachments.filter((_, i) => i !== idx)
      return {
        ...state,
        pendingAttachments: next,
        statusMessage: `Detached ${removed.name} (${next.length} remaining)`,
      }
    }

    case "clear_attachments":
      return {
        ...state,
        pendingAttachments: [],
        statusMessage: "Cleared pending attachments",
      }

    case "set_permission_mode":
      return {
        ...state,
        permissionMode: action.mode,
        modeDialogOpen: false,
        statusMessage: `Permission mode: ${action.mode}`,
      }

    case "set_plan_mode":
      return {
        ...state,
        planMode: action.active,
        modeDialogOpen: false,
        statusMessage: action.active ? "Plan mode active" : "Exited plan mode",
      }

    case "set_model":
      return {
        ...state,
        provider: action.provider,
        model: action.model,
        modelDialogOpen: false,
        statusMessage: `Switched model to ${action.provider}/${action.model}`,
      }

    case "set_cwd":
      return {
        ...state,
        cwd: action.cwd,
        statusMessage: `Working directory: ${action.cwd}`,
      }

    case "system_notice":
      return {
        ...state,
        entries: [
          ...state.entries,
          makeSystemEntry(action.level, action.text, action.time),
        ],
      }

    case "set_status_message":
      return { ...state, statusMessage: action.message }
  }
}
