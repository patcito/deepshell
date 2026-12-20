import { randomUUID } from "node:crypto"
import { runApp } from "tui"
import type { HarnessClientLike } from "../client/index.ts"
import type {
  ApprovalOutcome,
  ApprovalRequestResult,
  SdkUserQuestionResult,
} from "../protocol/index.ts"
import {
  createInitialState,
  HELP_TEXT,
  parseLocalSlashCommand,
  reduceState,
  type TuiAction,
  type TuiState,
} from "../state/index.ts"
import { dshTheme } from "./theme.ts"
import { createKeyHandler, createView, type TuiController } from "./view.ts"

export interface StartTuiAppOptions {
  client: HarnessClientLike
  cwd: string
  provider: string
  model: string
  sessionId?: string
  resume?: boolean
  mock: boolean
  connectionMode?: string
  startupNotice?: string
}

export async function startTuiApp(options: StartTuiAppOptions): Promise<void> {
  const initialSessionId = options.sessionId ?? `session-${randomUUID().replaceAll("-", "").slice(0, 12)}`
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

  const dispatch = (action: TuiAction): void => {
    state = reduceState(state, action)
    redrawFn()
  }

  const unsubNotify = options.client.onNotification((notification) => {
    dispatch({ type: "notification", notification })
  })

  const unsubExit = options.client.onExit((info) => {
    if (shuttingDown) return
    const reason = info.error
      ? `Runtime failed: ${info.error.message}`
      : `Runtime exited (code=${String(info.code)}, signal=${String(info.signal)})`
    dispatch({ type: "runtime_exited", message: reason })
  })

  options.client.onApprovalRequest(
    (params) =>
      new Promise<ApprovalRequestResult>((resolve) => {
        const id = `appr_${randomUUID().slice(0, 8)}`
        approvalResolvers.set(id, resolve)
        dispatch({ type: "approval_requested", approval: { ...params, id } })
      }),
  )

  options.client.onUserQuestion(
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
        dispatch({ type: "question_requested", question: params })
      }),
  )

  const handleSlashCommand = async (raw: string): Promise<boolean> => {
    const cmd = parseLocalSlashCommand(raw)
    if (!cmd) return false

    switch (cmd.kind) {
      case "help":
        dispatch({ type: "system_notice", level: "info", text: HELP_TEXT })
        return true

      case "new": {
        const nextId = `session-${randomUUID().replaceAll("-", "").slice(0, 12)}`
        dispatch({ type: "new_session", sessionId: nextId })
        return true
      }

      case "sessions":
        dispatch({ type: "set_sessions_dialog", open: true })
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
            ? await options.client.setWorkingDirectory(state.sessionId, cmd.path)
            : await options.client.getWorkingDirectory(state.sessionId)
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
      dispatch({ type: "set_draft", value: "" })
      void (async () => {
        if (await handleSlashCommand(value)) return
        if (state.connection !== "ready") {
          dispatch({
            type: "system_notice",
            level: "warn",
            text: "Runtime is not ready yet.",
          })
          return
        }
        dispatch({
          type: "user_submitted",
          id: `usr_${randomUUID().slice(0, 8)}`,
          text: value,
        })
        try {
          const res = await options.client.query(state.sessionId, value)
          if (res.kind === "command" && res.execution.result.text) {
            dispatch({
              type: "system_notice",
              level: res.execution.result.kind === "error" ? "error" : "info",
              text: res.execution.result.text,
            })
          }
        } catch (error) {
          dispatch({
            type: "system_notice",
            level: "error",
            text: `Query failed: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      })()
    },
    resolveApproval: (id: string, outcome: ApprovalOutcome) => {
      const resolver = approvalResolvers.get(id)
      approvalResolvers.delete(id)
      dispatch({ type: "approval_resolved", id, outcome })
      resolver?.({ outcome })
    },
    resolveQuestion: (requestId: string, result: SdkUserQuestionResult) => {
      const resolver = questionResolvers.get(requestId)
      questionResolvers.delete(requestId)
      dispatch({ type: "question_resolved", requestId, result })
      resolver?.(result)
    },
    selectSession: (sessionId: string) => {
      dispatch({ type: "switch_session", sessionId })
    },
    closeSessionsDialog: () => {
      dispatch({ type: "set_sessions_dialog", open: false })
    },
    toggleThinking: () => dispatch({ type: "toggle_thinking" }),
    toggleTools: () => dispatch({ type: "toggle_tools" }),
    quit: () => {
      if (shuttingDown) return
      shuttingDown = true
      for (const [id, resolver] of approvalResolvers) {
        approvalResolvers.delete(id)
        resolver({ outcome: "cancelled" })
      }
      for (const [id, resolver] of questionResolvers) {
        questionResolvers.delete(id)
        resolver({ cancelled: true })
      }
      stopFn()
    },
  }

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
      const initResult = await options.client.initialize({
        cwd: options.cwd,
        provider: options.provider,
        model: options.model,
        approvalRequests: true,
        capabilities: { userQuestions: true },
      })
      dispatch({ type: "connected", serverInfo: initResult.serverInfo })
      if (options.resume && options.sessionId) {
        await options.client.resumeSession(options.sessionId)
        dispatch({
          type: "system_notice",
          level: "info",
          text: `Resumed session ${options.sessionId}`,
        })
      }
    } catch (error) {
      dispatch({
        type: "connection_error",
        message: `Failed to initialize dsh runtime: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  })()

  try {
    await app.done()
  } finally {
    shuttingDown = true
    unsubNotify()
    unsubExit()
    await options.client.close()
  }
}
