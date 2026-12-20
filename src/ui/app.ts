import { randomUUID } from "node:crypto"
import { runApp } from "tui"
import {
  clearAccountGrant,
  inspectAuthStatus,
  runDeepSeekAccountLogin,
  saveApiKey,
} from "../auth/index.ts"
import {
  addWorkspace,
  formatRelativeTime,
  listConfiguredMcpServers,
  listInstalledPlugins,
  listPersistedSessions,
  listWorkspaces,
  removeWorkspace,
  resolveWorkspaceTarget,
  toggleMcpEnabled,
  togglePluginEnabled,
} from "../config/index.ts"
import {
  buildPromptContentBlocks,
  detectPastedFilePaths,
  loadAttachmentFromPath,
  readSystemClipboard,
  type PendingAttachment,
} from "../input/index.ts"
import type { HarnessClientLike } from "../client/index.ts"
import type {
  ApprovalOutcome,
  ApprovalRequestResult,
  SdkUserQuestionResult,
} from "../protocol/index.ts"
import {
  createInitialState,
  parseLocalSlashCommand,
  reduceState,
  SLASH_COMMANDS,
  type BelowPromptDrawer,
  type BelowPromptDrawerItem,
  type PermissionMode,
  type TuiAction,
  type TuiState,
} from "../state/index.ts"
import { createOscStatusEmitter, type OscStatusEmitter } from "./osc7501.ts"
import { dshTheme } from "./theme.ts"
import { createKeyHandler, createView, MODEL_PRESETS, type TuiController } from "./view.ts"

const PERMISSION_CYCLE: readonly PermissionMode[] = [
  "workspace-write",
  "read-only",
  "danger-full-access",
]

export interface StartTuiAppOptions {
  client: HarnessClientLike
  /** Optional factory to spawn a fresh client when switching provider/model via `/model` or `/login`. */
  clientFactory?: () => HarnessClientLike
  cwd: string
  dshHome?: string
  provider: string
  model: string
  sessionId?: string
  resume?: boolean
  mock: boolean
  connectionMode?: string
  startupNotice?: string
  osc?: OscStatusEmitter
}

function parseModeTarget(raw: string): PermissionMode | "plan" | null {
  switch (raw.trim().toLowerCase()) {
    case "workspace-write":
    case "default":
    case "write":
      return "workspace-write"
    case "read-only":
    case "readonly":
    case "ro":
      return "read-only"
    case "danger-full-access":
    case "full":
    case "full-access":
    case "yolo":
    case "auto":
      return "danger-full-access"
    case "plan":
      return "plan"
    default:
      return null
  }
}

export async function startTuiApp(options: StartTuiAppOptions): Promise<void> {
  const initialSessionId = options.sessionId ?? `session-${randomUUID().replaceAll("-", "").slice(0, 12)}`
  const osc = options.osc ?? createOscStatusEmitter()
  let activeClient: HarnessClientLike = options.client
  let state: TuiState = createInitialState({
    sessionId: initialSessionId,
    cwd: options.cwd,
    provider: options.provider,
    model: options.model,
    mock: options.mock,
    connectionMode: options.connectionMode,
  })
  if (options.startupNotice) {
    state = reduceState(state, {
      type: "system_notice",
      level: "info",
      text: options.startupNotice,
    })
  }

  const approvalResolvers = new Map<string, (result: ApprovalRequestResult) => void>()
  const questionResolvers = new Map<string, (result: SdkUserQuestionResult) => void>()

  let redrawFn: () => void = () => {}
  let stopFn: () => void = () => {}
  let shuttingDown = false
  let reinitializing = false
  let lastPromptSummary = ""
  let oauthAbort: AbortController | undefined
  let unsubNotify: () => void = () => {}
  let unsubExit: () => void = () => {}

  const dispatch = (action: TuiAction): void => {
    state = reduceState(state, action)
    redrawFn()
  }

  const bindClient = (client: HarnessClientLike): void => {
    unsubNotify()
    unsubExit()
    activeClient = client

    unsubNotify = client.onNotification((notification) => {
      dispatch({ type: "notification", notification })

      if (notification.method === "session.event" && notification.params.sessionId === state.sessionId) {
        const ev = notification.params.event
        if (ev.type === "turn/start") {
          osc.emit({ state: "working", msg: lastPromptSummary || "Running turn" })
        } else if (ev.type === "turn/end") {
          const reason = (ev.data as { reason?: { kind?: string; error?: { message?: string } } })?.reason
          if (reason?.kind === "error") {
            osc.emit({ state: "error", msg: reason.error?.message ?? "Turn failed" })
          } else {
            const lastAssistant = [...state.entries].reverse().find((e) => e.kind === "assistant")
            const summary =
              lastAssistant?.kind === "assistant"
                ? lastAssistant.text.split("\n")[0] ?? "Turn completed"
                : "Turn completed"
            osc.emit({ state: "done", msg: summary })
          }
        }
      }
    })

    unsubExit = client.onExit((info) => {
      if (shuttingDown || reinitializing) return
      const reason = info.error
        ? `Runtime failed: ${info.error.message}`
        : `Runtime exited (code=${String(info.code)}, signal=${String(info.signal)})`
      osc.emit({ state: "error", msg: reason })
      dispatch({ type: "runtime_exited", message: reason })
    })

    client.onApprovalRequest(
      (params) =>
        new Promise<ApprovalRequestResult>((resolve) => {
          const id = `appr_${randomUUID().slice(0, 8)}`
          approvalResolvers.set(id, resolve)
          osc.emit({
            state: "blocked",
            kind: "permission",
            msg: `approve ${params.toolName}${params.reason ? `: ${params.reason}` : ""}`,
          })
          dispatch({ type: "approval_requested", approval: { ...params, id } })
        }),
    )

    client.onUserQuestion(
      (params, { signal }) =>
        new Promise<SdkUserQuestionResult>((resolve) => {
          const onAbort = (): void => {
            questionResolvers.delete(params.requestId)
            dispatch({ type: "question_cancelled", requestId: params.requestId })
            resolve({ cancelled: true })
          }
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener("abort", onAbort, { once: true })
          questionResolvers.set(params.requestId, (result) => {
            signal.removeEventListener("abort", onAbort)
            resolve(result)
          })
          const qText = params.questions[0]?.question ?? "Waiting for your answer"
          osc.emit({ state: "blocked", kind: "question", msg: qText })
          dispatch({ type: "question_requested", question: params })
        }),
    )
  }

  bindClient(activeClient)

  const sendQueryToRuntime = async (
    text: string,
    recordUserEntry: boolean,
    attachments: readonly PendingAttachment[] = [],
  ): Promise<void> => {
    if (state.connection !== "ready") {
      dispatch({ type: "system_notice", level: "warn", text: "Runtime is not ready yet." })
      return
    }
    const displayText =
      attachments.length > 0
        ? [
            ...attachments.map((a) => `[📎 ${a.name}]`),
            ...(text ? [text] : []),
          ].join(" ")
        : text
    lastPromptSummary = displayText
    if (recordUserEntry) {
      dispatch({
        type: "user_submitted",
        id: `usr_${randomUUID().slice(0, 8)}`,
        text: displayText,
      })
      // Signal working immediately so terminal sidebars update before the first delta arrives
      osc.emit({ state: "working", msg: displayText || "Running turn" })
    }
    try {
      const payload =
        attachments.length > 0 ? buildPromptContentBlocks(text, attachments) : text
      const res = await activeClient.query(state.sessionId, payload)
      if (res.kind === "command" && res.execution.result.text) {
        dispatch({
          type: "system_notice",
          level: res.execution.result.kind === "error" ? "error" : "info",
          text: res.execution.result.text,
        })
      }
    } catch (error) {
      osc.emit({
        state: "error",
        msg: error instanceof Error ? error.message : String(error),
      })
      dispatch({
        type: "system_notice",
        level: "error",
        text: `Query failed: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  const applyModeChange = async (mode: PermissionMode | "plan"): Promise<void> => {
    if (mode === "plan") {
      dispatch({ type: "set_plan_mode", active: !state.planMode })
      await sendQueryToRuntime("/plan", false)
      return
    }
    dispatch({ type: "set_permission_mode", mode })
    dispatch({ type: "set_plan_mode", active: false })
    await sendQueryToRuntime(`/permission ${mode}`, false)
  }

  const switchModelRoute = async (provider: string, model: string): Promise<void> => {
    dispatch({ type: "set_model", provider, model })
    if (!options.clientFactory) {
      dispatch({
        type: "system_notice",
        level: "info",
        text: `Model updated to ${provider}/${model} (active on next runtime launch).`,
      })
      return
    }
    reinitializing = true
    try {
      await activeClient.close()
      const nextClient = options.clientFactory()
      bindClient(nextClient)
      const initResult = await nextClient.initialize({
        cwd: state.cwd,
        provider,
        model,
        approvalRequests: true,
        capabilities: { userQuestions: true },
      })
      dispatch({ type: "connected", serverInfo: initResult.serverInfo })
      try {
        await nextClient.resumeSession(state.sessionId, { permissionMode: state.permissionMode })
      } catch {
        // Fresh session with no persisted history yet is expected.
      }
      dispatch({
        type: "system_notice",
        level: "info",
        text: `Switched live runtime to ${provider}/${model}.`,
      })
    } catch (error) {
      dispatch({
        type: "connection_error",
        message: `Failed to switch model to ${provider}/${model}: ${error instanceof Error ? error.message : String(error)}`,
      })
    } finally {
      reinitializing = false
    }
  }

  const buildPluginDrawerItems = async (): Promise<BelowPromptDrawerItem[]> => {
    const plugins = await listInstalledPlugins({ dshHome: options.dshHome })
    return plugins.map((p) => ({
      value: p.name,
      label: p.version ? `${p.name}@${p.version}` : p.name,
      detail: `${p.enabled ? "enabled" : "disabled"} · ${p.source}`,
      status: p.enabled ? "enabled" : "disabled",
    }))
  }

  const buildMcpDrawerItems = async (): Promise<BelowPromptDrawerItem[]> => {
    const servers = await listConfiguredMcpServers({ dshHome: options.dshHome })
    return servers.map((s) => ({
      value: s.name,
      label: s.name,
      detail: `${s.enabled ? "enabled" : "disabled"} · ${s.transport} · ${s.target} (${s.source})`,
      status: s.enabled ? "enabled" : "disabled",
    }))
  }

  const buildWorkspaceDrawerItems = async (): Promise<BelowPromptDrawerItem[]> => {
    const workspaces = await listWorkspaces({ dshHome: options.dshHome })
    return workspaces.map((w) => ({
      value: w.path,
      label: w.title,
      detail: `${w.path}${w.exists ? "" : " (missing)"}${w.sessionCount > 0 ? ` · ${w.sessionCount} sessions` : ""}`,
      status: w.path === state.cwd ? "active" : w.exists ? "enabled" : "disabled",
    }))
  }

  const switchWorkspaceDirectory = async (dirPath: string, title?: string): Promise<void> => {
    try {
      const nextCwd = await activeClient.setWorkingDirectory(state.sessionId, dirPath)
      dispatch({ type: "set_cwd", cwd: nextCwd })
      dispatch({
        type: "system_notice",
        level: "info",
        text: title ? `Switched workspace to ${title} (${nextCwd})` : `Switched workspace to ${nextCwd}`,
      })
    } catch (error) {
      dispatch({
        type: "system_notice",
        level: "error",
        text: `Failed to switch workspace: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  const handleSlashCommand = async (raw: string): Promise<boolean> => {
    const cmd = parseLocalSlashCommand(raw)
    if (!cmd) return false

    switch (cmd.kind) {
      case "help":
        dispatch({
          type: "set_drawer",
          drawer: {
            kind: "help",
            title: "Commands",
            subtitle: `${SLASH_COMMANDS.length} available`,
            items: SLASH_COMMANDS.map((c) => ({
              value: c.name,
              label: c.usage ? `${c.name} ${c.usage}` : c.name,
              detail: c.description,
              status: c.category === "dsh" ? "active" : "muted",
            })),
            filter: "",
            selectedIndex: 0,
            hint: "↑↓ move · enter run · type to filter · esc close",
          },
        })
        return true

      case "login": {
        const status = await inspectAuthStatus({ dshHome: options.dshHome })
        if (cmd.target === "account") {
          dispatch({
            type: "set_login_dialog",
            dialog: {
              open: true,
              step: "oauth-waiting",
              accountSignedIn: status.accountSignedIn,
              apiKeyConfigured: status.apiKeyConfigured,
              apiKeySource: status.apiKeySource,
            },
          })
          controller.startOAuthLogin()
          return true
        }
        if (cmd.target === "api-key") {
          dispatch({
            type: "set_login_dialog",
            dialog: {
              open: true,
              step: "api-key",
              accountSignedIn: status.accountSignedIn,
              apiKeyConfigured: status.apiKeyConfigured,
              apiKeySource: status.apiKeySource,
            },
          })
          return true
        }
        dispatch({
          type: "set_login_dialog",
          dialog: {
            open: true,
            step: "menu",
            accountSignedIn: status.accountSignedIn,
            apiKeyConfigured: status.apiKeyConfigured,
            apiKeySource: status.apiKeySource,
          },
        })
        return true
      }

      case "new": {
        const nextId = `session-${randomUUID().replaceAll("-", "").slice(0, 12)}`
        dispatch({ type: "new_session", sessionId: nextId })
        return true
      }

      case "sessions": {
        const persisted = await listPersistedSessions({ dshHome: options.dshHome })
        const merged = new Map<string, BelowPromptDrawerItem>()
        for (const s of state.sessions) {
          merged.set(s.id, {
            value: s.id,
            label: s.title ? `${s.title} (${s.id})` : s.id,
            detail: `${s.turnCount} turns · ${s.cwd}`,
            status: s.id === state.sessionId ? "active" : "enabled",
          })
        }
        for (const p of persisted) {
          if (merged.has(p.id)) continue
          merged.set(p.id, {
            value: p.id,
            label: p.title ?? p.preview ?? p.id,
            detail: `${formatRelativeTime(p.updatedAt)} · ${p.id}${p.cwd ? ` · ${p.cwd}` : ""}`,
            status: p.id === state.sessionId ? "active" : "muted",
          })
        }
        const items = [...merged.values()]
        const activeIdx = Math.max(0, items.findIndex((i) => i.value === state.sessionId))
        dispatch({
          type: "set_drawer",
          drawer: {
            kind: "sessions",
            title: "Sessions",
            subtitle: `${items.length}`,
            items,
            filter: "",
            selectedIndex: activeIdx,
            emptyMessage: "(no sessions yet)",
            hint: "↑↓ move · enter switch/resume · type to filter · esc close",
          },
        })
        return true
      }

      case "workspace": {
        if (cmd.action === "list") {
          const items = await buildWorkspaceDrawerItems()
          const activeIdx = Math.max(0, items.findIndex((i) => i.status === "active"))
          dispatch({
            type: "set_drawer",
            drawer: {
              kind: "workspaces",
              title: "Workspaces",
              subtitle: "~/.dsh/storages/workspace.json",
              items,
              filter: "",
              selectedIndex: activeIdx,
              emptyMessage: "(no workspaces registered — use /workspace add <path>)",
              hint: "↑↓ move · enter switch · type to filter · /workspace add <path> · esc close",
            },
          })
          return true
        }
        if (cmd.action === "add" && cmd.target) {
          try {
            const added = await addWorkspace(cmd.target, {
              title: cmd.title,
              dshHome: options.dshHome,
              cwd: state.cwd,
            })
            await switchWorkspaceDirectory(added.path, added.title)
          } catch (error) {
            dispatch({
              type: "system_notice",
              level: "error",
              text: `Failed to add workspace: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
          return true
        }
        if (cmd.action === "remove" && cmd.target) {
          try {
            const removed = await removeWorkspace(cmd.target, {
              dshHome: options.dshHome,
              cwd: state.cwd,
            })
            dispatch({
              type: "system_notice",
              level: "info",
              text: `Removed workspace ${removed.title} (${removed.path}). Files on disk were not modified.`,
            })
          } catch (error) {
            dispatch({
              type: "system_notice",
              level: "error",
              text: `Failed to remove workspace: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
          return true
        }
        if (cmd.target) {
          const resolved = await resolveWorkspaceTarget(cmd.target, {
            dshHome: options.dshHome,
            cwd: state.cwd,
          })
          await switchWorkspaceDirectory(resolved.path, resolved.title)
        }
        return true
      }

      case "attach": {
        if (!cmd.path) {
          dispatch({
            type: "system_notice",
            level: "warn",
            text: "Usage: /attach <path> (or press Ctrl+V / drag & drop a file)",
          })
          return true
        }
        try {
          const att = await loadAttachmentFromPath(cmd.path, state.cwd)
          dispatch({ type: "add_attachments", attachments: [att] })
        } catch (error) {
          dispatch({
            type: "system_notice",
            level: "error",
            text: `Failed to attach file: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
        return true
      }

      case "detach":
        if (cmd.index !== undefined) {
          dispatch({ type: "remove_attachment", index: cmd.index })
        } else {
          dispatch({ type: "clear_attachments" })
        }
        return true

      case "mode": {
        if (!cmd.target || cmd.target.trim().toLowerCase() === "list") {
          const items: BelowPromptDrawerItem[] = [
            {
              value: "workspace-write",
              label: "workspace-write",
              detail: "edit workspace, ask approvals",
              status: !state.planMode && state.permissionMode === "workspace-write" ? "active" : "muted",
            },
            {
              value: "read-only",
              label: "read-only",
              detail: "inspect only, ask approvals",
              status: !state.planMode && state.permissionMode === "read-only" ? "active" : "muted",
            },
            {
              value: "danger-full-access",
              label: "danger-full-access",
              detail: "full access, auto-approve",
              status: !state.planMode && state.permissionMode === "danger-full-access" ? "active" : "muted",
            },
            {
              value: "plan",
              label: "plan",
              detail: "toggle plan-only mode (/plan)",
              status: state.planMode ? "active" : "muted",
            },
          ]
          const activeIdx = Math.max(0, items.findIndex((i) => i.status === "active"))
          dispatch({
            type: "set_drawer",
            drawer: {
              kind: "modes",
              title: "Modes",
              subtitle: state.planMode ? "plan" : state.permissionMode,
              items,
              filter: "",
              selectedIndex: activeIdx,
              hint: "↑↓ move · enter select · type to filter · esc close",
            },
          })
          return true
        }
        const parsed = parseModeTarget(cmd.target)
        if (!parsed) {
          dispatch({
            type: "system_notice",
            level: "warn",
            text: `Unknown mode "${cmd.target}". Use: workspace-write, read-only, danger-full-access, plan, or list.`,
          })
          return true
        }
        await applyModeChange(parsed)
        return true
      }

      case "permission": {
        if (!cmd.target || cmd.target.trim().toLowerCase() === "list") {
          const items: BelowPromptDrawerItem[] = [
            {
              value: "workspace-write",
              label: "workspace-write",
              detail: "edit workspace, ask approvals",
              status: state.permissionMode === "workspace-write" ? "active" : "muted",
            },
            {
              value: "read-only",
              label: "read-only",
              detail: "inspect only, ask approvals",
              status: state.permissionMode === "read-only" ? "active" : "muted",
            },
            {
              value: "danger-full-access",
              label: "danger-full-access",
              detail: "full access, auto-approve",
              status: state.permissionMode === "danger-full-access" ? "active" : "muted",
            },
          ]
          const activeIdx = Math.max(0, items.findIndex((i) => i.status === "active"))
          dispatch({
            type: "set_drawer",
            drawer: {
              kind: "modes",
              title: "Permissions",
              subtitle: state.permissionMode,
              items,
              filter: "",
              selectedIndex: activeIdx,
              hint: "↑↓ move · enter select · type to filter · esc close",
            },
          })
          return true
        }
        const parsed = parseModeTarget(cmd.target)
        if (!parsed || parsed === "plan") {
          dispatch({
            type: "system_notice",
            level: "warn",
            text: `Unknown permission preset "${cmd.target}". Use: workspace-write, read-only, or danger-full-access.`,
          })
          return true
        }
        await applyModeChange(parsed)
        return true
      }

      case "model": {
        if (!cmd.target || cmd.target.trim().toLowerCase() === "list") {
          const currentKey = `${state.provider}/${state.model}`
          const items: BelowPromptDrawerItem[] = MODEL_PRESETS.map((p) => ({
            value: p.value,
            label: p.value,
            detail: p.label,
            status: p.value === currentKey ? "active" : "muted",
          }))
          const activeIdx = Math.max(0, items.findIndex((i) => i.value === currentKey))
          dispatch({
            type: "set_drawer",
            drawer: {
              kind: "models",
              title: "Models",
              subtitle: currentKey,
              items,
              filter: "",
              selectedIndex: activeIdx,
              hint: "↑↓ move · enter switch · type to filter · esc close",
            },
          })
          return true
        }
        const slashIdx = cmd.target.indexOf("/")
        const provider = slashIdx > 0 ? cmd.target.slice(0, slashIdx) : state.provider
        const model = slashIdx > 0 ? cmd.target.slice(slashIdx + 1) : cmd.target
        await switchModelRoute(provider, model)
        return true
      }

      case "plugin": {
        const args = cmd.args?.trim() ?? ""
        if (!args || args.toLowerCase() === "list") {
          const items = await buildPluginDrawerItems()
          dispatch({
            type: "set_drawer",
            drawer: {
              kind: "plugins",
              title: "Installed Plugins",
              subtitle: "~/.dsh",
              items,
              filter: "",
              selectedIndex: 0,
              emptyMessage: "(none installed in ~/.dsh)",
              hint: "↑↓ move · enter/space toggle · type to filter · /plugin install <pkg> · esc close",
            },
          })
          return true
        }
        await sendQueryToRuntime(`Use plugin_manager to ${args}`, true)
        return true
      }

      case "mcp": {
        const args = cmd.args?.trim() ?? ""
        if (!args || args.toLowerCase() === "list") {
          const items = await buildMcpDrawerItems()
          dispatch({
            type: "set_drawer",
            drawer: {
              kind: "mcp",
              title: "MCP Servers",
              subtitle: "~/.dsh",
              items,
              filter: "",
              selectedIndex: 0,
              emptyMessage: "(none configured in ~/.dsh)",
              hint: "↑↓ move · enter/space toggle · type to filter · esc close",
            },
          })
          return true
        }
        await sendQueryToRuntime(`Inspect MCP servers: ${args}`, true)
        return true
      }

      case "stop":
        dispatch({
          type: "system_notice",
          level: "warn",
          text: "Note: `dsh-sdk-jsonrpc-server` does not expose a wire-level turn cancel RPC. Press Ctrl+C to stop and exit cleanly.",
        })
        return true

      case "toggle-thinking":
        dispatch({ type: "toggle_thinking" })
        return true

      case "toggle-tools":
        dispatch({ type: "toggle_tools" })
        return true

      case "clear":
        dispatch({ type: "clear_transcript" })
        return true

      case "cwd": {
        try {
          const nextCwd = cmd.path
            ? await activeClient.setWorkingDirectory(state.sessionId, cmd.path)
            : await activeClient.getWorkingDirectory(state.sessionId)
          dispatch({ type: "set_cwd", cwd: nextCwd })
          dispatch({ type: "system_notice", level: "info", text: `Working directory: ${nextCwd}` })
        } catch (error) {
          dispatch({
            type: "system_notice",
            level: "error",
            text: `Failed to update cwd: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
        return true
      }

      case "quit":
        controller.quit()
        return true
    }
  }

  const controller: TuiController = {
    getState: () => state,
    setDraft: (value) => dispatch({ type: "set_draft", value }),
    submitInput: (value) => {
      const queuedAttachments = state.pendingAttachments
      if (value) dispatch({ type: "record_history", value })
      dispatch({ type: "set_draft", value: "" })
      void (async () => {
        // Always intercept local TUI slash commands (like /detach, /attach, /help) even when attachments are queued!
        if (value && (await handleSlashCommand(value))) return
        await sendQueryToRuntime(value, true, queuedAttachments)
      })()
    },
    resolveApproval: (id: string, outcome: ApprovalOutcome) => {
      const resolver = approvalResolvers.get(id)
      approvalResolvers.delete(id)
      dispatch({ type: "approval_resolved", id, outcome })
      osc.emit({ state: "working", msg: lastPromptSummary || "Continuing turn" })
      resolver?.({ outcome })
    },
    resolveQuestion: (requestId: string, result: SdkUserQuestionResult) => {
      const resolver = questionResolvers.get(requestId)
      questionResolvers.delete(requestId)
      dispatch({ type: "question_resolved", requestId, result })
      osc.emit({ state: "working", msg: lastPromptSummary || "Continuing turn" })
      resolver?.(result)
    },
    selectSession: (sessionId: string) => {
      dispatch({ type: "switch_session", sessionId })
    },
    closeSessionsDialog: () => {
      dispatch({ type: "set_sessions_dialog", open: false })
    },
    selectMode: (mode: PermissionMode | "plan") => {
      void applyModeChange(mode)
    },
    cycleMode: () => {
      const idx = PERMISSION_CYCLE.indexOf(state.permissionMode)
      const next = PERMISSION_CYCLE[(idx + 1) % PERMISSION_CYCLE.length] ?? "workspace-write"
      void applyModeChange(next)
    },
    closeModeDialog: () => {
      dispatch({ type: "set_mode_dialog", open: false })
    },
    selectModel: (provider: string, model: string) => {
      void switchModelRoute(provider, model)
    },
    closeModelDialog: () => {
      dispatch({ type: "set_model_dialog", open: false })
    },
    startOAuthLogin: () => {
      oauthAbort?.abort(new Error("Superseded by new sign-in"))
      const ac = new AbortController()
      oauthAbort = ac
      void (async () => {
        const status = await inspectAuthStatus({ dshHome: options.dshHome })
        dispatch({
          type: "set_login_dialog",
          dialog: {
            open: true,
            step: "oauth-waiting",
            accountSignedIn: status.accountSignedIn,
            apiKeyConfigured: status.apiKeyConfigured,
            apiKeySource: status.apiKeySource,
          },
        })
        try {
          await runDeepSeekAccountLogin({
            dshHome: options.dshHome,
            signal: ac.signal,
            onAuthorizeUrl: (authorizeUrl) => {
              if (!state.loginDialog.open) return
              dispatch({
                type: "set_login_dialog",
                dialog: {
                  ...state.loginDialog,
                  step: "oauth-waiting",
                  authorizeUrl,
                },
              })
            },
          })
          dispatch({ type: "set_login_dialog", dialog: { open: false } })
          dispatch({
            type: "system_notice",
            level: "info",
            text: "Signed in to DeepSeek Account (credentials saved to ~/.dsh/.credentials.yaml, 0600).",
          })
          await switchModelRoute("deepseek-account", "deepseek-flash")
        } catch (error) {
          if (ac.signal.aborted) return
          const refreshed = await inspectAuthStatus({ dshHome: options.dshHome })
          dispatch({
            type: "set_login_dialog",
            dialog: {
              open: true,
              step: "menu",
              accountSignedIn: refreshed.accountSignedIn,
              apiKeyConfigured: refreshed.apiKeyConfigured,
              apiKeySource: refreshed.apiKeySource,
              error: `Sign-in failed: ${error instanceof Error ? error.message : String(error)}`,
            },
          })
        } finally {
          if (oauthAbort === ac) oauthAbort = undefined
        }
      })()
    },
    startApiKeyLogin: () => {
      void (async () => {
        const status = await inspectAuthStatus({ dshHome: options.dshHome })
        dispatch({
          type: "set_login_dialog",
          dialog: {
            open: true,
            step: "api-key",
            accountSignedIn: status.accountSignedIn,
            apiKeyConfigured: status.apiKeyConfigured,
            apiKeySource: status.apiKeySource,
          },
        })
      })()
    },
    submitApiKey: (apiKey: string) => {
      void (async () => {
        try {
          await saveApiKey(apiKey, { dshHome: options.dshHome })
          dispatch({ type: "set_login_dialog", dialog: { open: false } })
          dispatch({
            type: "system_notice",
            level: "info",
            text: "Saved DEEPSEEK_API_KEY to ~/.dsh/.credentials.yaml (0600).",
          })
          await switchModelRoute("deepseek-official", state.model || "deepseek-flash")
        } catch (error) {
          const status = await inspectAuthStatus({ dshHome: options.dshHome })
          dispatch({
            type: "set_login_dialog",
            dialog: {
              open: true,
              step: "api-key",
              accountSignedIn: status.accountSignedIn,
              apiKeyConfigured: status.apiKeyConfigured,
              apiKeySource: status.apiKeySource,
              error: error instanceof Error ? error.message : String(error),
            },
          })
        }
      })()
    },
    useLoginProvider: (provider: "deepseek-account" | "deepseek-official") => {
      dispatch({ type: "set_login_dialog", dialog: { open: false } })
      const nextModel =
        provider === "deepseek-account" ? "deepseek-flash" : state.model || "deepseek-flash"
      void switchModelRoute(provider, nextModel)
    },
    signOutAccount: () => {
      void (async () => {
        await clearAccountGrant({ dshHome: options.dshHome })
        dispatch({ type: "set_login_dialog", dialog: { open: false } })
        dispatch({
          type: "system_notice",
          level: "info",
          text: "Signed out of DeepSeek Account (removed grant from ~/.dsh/.credentials.yaml).",
        })
      })()
    },
    closeLoginDialog: () => {
      oauthAbort?.abort(new Error("Sign-in cancelled"))
      oauthAbort = undefined
      dispatch({ type: "set_login_dialog", dialog: { open: false } })
    },
    closeDrawer: () => {
      dispatch({ type: "set_drawer", drawer: null })
    },
    setDrawerFilter: (filter: string) => {
      dispatch({ type: "drawer_set_filter", filter })
    },
    moveDrawerSelection: (delta: -1 | 1) => {
      dispatch({ type: "drawer_move", delta })
    },
    activateDrawerItem: (drawer: BelowPromptDrawer, item: BelowPromptDrawerItem) => {
      void (async () => {
        switch (drawer.kind) {
          case "plugins": {
            try {
              const res = await togglePluginEnabled(item.value, { dshHome: options.dshHome })
              const items = await buildPluginDrawerItems()
              dispatch({ type: "drawer_update_items", items })
              dispatch({
                type: "set_status_message",
                message: `Plugin ${item.value}: ${res.enabled ? "enabled" : "disabled"} (saved to ~/.dsh)`,
              })
            } catch (error) {
              dispatch({
                type: "system_notice",
                level: "error",
                text: `Failed to toggle plugin: ${error instanceof Error ? error.message : String(error)}`,
              })
            }
            return
          }

          case "mcp": {
            try {
              const res = await toggleMcpEnabled(item.value, { dshHome: options.dshHome })
              const items = await buildMcpDrawerItems()
              dispatch({ type: "drawer_update_items", items })
              dispatch({
                type: "set_status_message",
                message: `MCP server ${item.value}: ${res.enabled ? "enabled" : "disabled"} (saved to ~/.dsh)`,
              })
            } catch (error) {
              dispatch({
                type: "system_notice",
                level: "error",
                text: `Failed to toggle MCP server: ${error instanceof Error ? error.message : String(error)}`,
              })
            }
            return
          }

          case "sessions": {
            dispatch({ type: "set_drawer", drawer: null })
            const inMemory = state.sessions.some((s) => s.id === item.value)
            dispatch({ type: "switch_session", sessionId: item.value })
            if (!inMemory && state.connection === "ready") {
              try {
                await activeClient.resumeSession(item.value)
                dispatch({
                  type: "system_notice",
                  level: "info",
                  text: `Resumed session ${item.value}`,
                })
              } catch (error) {
                dispatch({
                  type: "system_notice",
                  level: "warn",
                  text: `Could not resume ${item.value}: ${error instanceof Error ? error.message : String(error)}`,
                })
              }
            }
            return
          }

          case "workspaces": {
            dispatch({ type: "set_drawer", drawer: null })
            await switchWorkspaceDirectory(item.value, item.label)
            return
          }

          case "models": {
            dispatch({ type: "set_drawer", drawer: null })
            const preset = MODEL_PRESETS.find((p) => p.value === item.value)
            if (preset) {
              await switchModelRoute(preset.provider, preset.model)
            }
            return
          }

          case "modes": {
            dispatch({ type: "set_drawer", drawer: null })
            const parsed = parseModeTarget(item.value)
            if (parsed) {
              await applyModeChange(parsed)
            }
            return
          }

          case "help": {
            dispatch({ type: "set_drawer", drawer: null })
            const cmd = SLASH_COMMANDS.find((c) => c.name === item.value)
            if (!cmd) return
            if (cmd.requiresArgs) {
              dispatch({ type: "set_draft", value: `${cmd.name} ` })
            } else {
              controller.submitInput(cmd.name)
            }
            return
          }
        }
      })()
    },
    pasteFromClipboard: () => {
      void (async () => {
        const res = await readSystemClipboard(state.cwd)
        if (res.kind === "attachments") {
          dispatch({ type: "add_attachments", attachments: res.attachments })
          return
        }
        if (res.kind === "text") {
          dispatch({ type: "set_draft", value: `${state.draft}${res.text}` })
          return
        }
        dispatch({
          type: "set_status_message",
          message: "Clipboard is empty (or wl-paste/xclip/pbpaste unavailable)",
        })
      })()
    },
    handleBracketedPaste: (pastedText: string, previousDraft: string) => {
      void (async () => {
        const paths = await detectPastedFilePaths(pastedText, state.cwd)
        if (paths.length === 0) return
        const attachments: PendingAttachment[] = []
        for (const p of paths) {
          try {
            attachments.push(await loadAttachmentFromPath(p, state.cwd))
          } catch {
            // ignore unreadable
          }
        }
        if (attachments.length === 0) return
        dispatch({ type: "set_draft", value: previousDraft })
        dispatch({ type: "add_attachments", attachments })
      })()
    },
    toggleThinking: () => dispatch({ type: "toggle_thinking" }),
    toggleTools: () => dispatch({ type: "toggle_tools" }),
    quit: () => {
      if (shuttingDown) return
      shuttingDown = true
      oauthAbort?.abort(new Error("Exiting DeepShell"))
      oauthAbort = undefined
      for (const [id, resolver] of approvalResolvers) {
        approvalResolvers.delete(id)
        resolver({ outcome: "cancelled" })
      }
      for (const [id, resolver] of questionResolvers) {
        questionResolvers.delete(id)
        resolver({ cancelled: true })
      }
      osc.clear()
      stopFn()
    },
  }

  osc.emit({ state: "idle" })

  const app = runApp({
    fps: 15,
    mouse: true,
    theme: dshTheme,
    view: createView(controller),
    keys: createKeyHandler(controller),
  })
  redrawFn = () => app.redraw()
  stopFn = () => app.stop()

  // Initialize runtime handshake in the background while the TUI is already live.
  void (async () => {
    try {
      const initResult = await activeClient.initialize({
        cwd: options.cwd,
        provider: options.provider,
        model: options.model,
        approvalRequests: true,
        capabilities: { userQuestions: true },
      })
      dispatch({ type: "connected", serverInfo: initResult.serverInfo })
      if (options.resume && options.sessionId) {
        await activeClient.resumeSession(options.sessionId)
        dispatch({
          type: "system_notice",
          level: "info",
          text: `Resumed session ${options.sessionId}`,
        })
      }
    } catch (error) {
      const msg = `Failed to initialize dsh runtime: ${error instanceof Error ? error.message : String(error)}`
      osc.emit({ state: "error", msg })
      dispatch({ type: "connection_error", message: msg })
    }
  })()

  try {
    await app.done()
  } finally {
    shuttingDown = true
    unsubNotify()
    unsubExit()
    osc.clear()
    await activeClient.close()
  }
}
