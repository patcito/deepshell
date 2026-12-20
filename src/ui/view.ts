import {
  center,
  createMarkdown,
  Dialog,
  drawLines,
  type Frame,
  type Key,
  type Line,
  Listbox,
  matchesShortcut,
  ScrollArea,
  split,
  Textarea,
  text,
  truncate,
  wrap,
} from "tui"
import { maskSecret } from "../auth/index.ts"
import type { ApprovalOutcome, SdkUserQuestionResult } from "../protocol/index.ts"
import type { PermissionMode, TuiState } from "../state/index.ts"
import { COLORS } from "./theme.ts"

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

export const MODEL_PRESETS: readonly { value: string; label: string; provider: string; model: string }[] = [
  {
    value: "deepseek-account/deepseek-flash",
    label: "deepseek-flash (DeepSeek Account · no API key)",
    provider: "deepseek-account",
    model: "deepseek-flash",
  },
  {
    value: "deepseek-account/deepseek-v4-pro",
    label: "deepseek-v4-pro (DeepSeek Account · no API key)",
    provider: "deepseek-account",
    model: "deepseek-v4-pro",
  },
  {
    value: "deepseek-official/deepseek-flash",
    label: "deepseek-flash (API key · deepseek-official)",
    provider: "deepseek-official",
    model: "deepseek-flash",
  },
  {
    value: "deepseek-official/deepseek-v4-flash",
    label: "deepseek-v4-flash (API key · deepseek-official)",
    provider: "deepseek-official",
    model: "deepseek-v4-flash",
  },
  {
    value: "deepseek-official/deepseek-reasoner",
    label: "deepseek-reasoner (API key · deepseek-official)",
    provider: "deepseek-official",
    model: "deepseek-reasoner",
  },
]

export interface TuiController {
  getState(): TuiState
  setDraft(value: string): void
  submitInput(value: string): void
  resolveApproval(id: string, outcome: ApprovalOutcome): void
  resolveQuestion(requestId: string, result: SdkUserQuestionResult): void
  selectSession(sessionId: string): void
  closeSessionsDialog(): void
  selectMode(mode: PermissionMode | "plan"): void
  cycleMode(): void
  closeModeDialog(): void
  selectModel(provider: string, model: string): void
  closeModelDialog(): void
  startOAuthLogin(): void
  startApiKeyLogin(): void
  submitApiKey(apiKey: string): void
  useLoginProvider(provider: "deepseek-account" | "deepseek-official"): void
  signOutAccount(): void
  closeLoginDialog(): void
  toggleThinking(): void
  toggleTools(): void
  quit(): void
}

function formatTokens(total: number): string {
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k tok`
  return `${total} tok`
}

function shortId(id: string, max = 14): string {
  return id.length <= max ? id : `${id.slice(0, max - 1)}…`
}

function compactArgs(raw: string, maxWidth: number): string {
  const oneLine = raw.replace(/\s+/g, " ").trim()
  return truncate(oneLine, Math.max(12, maxWidth))
}

export function createKeyHandler(controller: TuiController): (key: Key, frame: Frame) => boolean {
  return (key: Key) => {
    const state = controller.getState()

    if (matchesShortcut(key, "ctrl+c")) {
      controller.quit()
      return true
    }

    // Active approval dialog shortcuts: y / n / c / esc
    const pendingApproval = state.pendingApprovals[0]
    if (pendingApproval) {
      if (matchesShortcut(key, "y") || matchesShortcut(key, "shift+y")) {
        controller.resolveApproval(pendingApproval.id, "allowed-once")
        return true
      }
      if (matchesShortcut(key, "n") || matchesShortcut(key, "shift+n")) {
        controller.resolveApproval(pendingApproval.id, "rejected")
        return true
      }
      if (
        matchesShortcut(key, "c") ||
        matchesShortcut(key, "shift+c") ||
        matchesShortcut(key, "escape")
      ) {
        controller.resolveApproval(pendingApproval.id, "cancelled")
        return true
      }
      return false
    }

    // Active user question dialog escape shortcut
    const pendingQuestion = state.pendingQuestions[0]
    if (pendingQuestion) {
      if (matchesShortcut(key, "escape")) {
        controller.resolveQuestion(pendingQuestion.requestId, { cancelled: true })
        return true
      }
      return false
    }

    if (state.sessionsDialogOpen) {
      if (matchesShortcut(key, "escape")) {
        controller.closeSessionsDialog()
        return true
      }
      return false
    }

    if (state.modeDialogOpen) {
      if (matchesShortcut(key, "escape")) {
        controller.closeModeDialog()
        return true
      }
      return false
    }

    if (state.modelDialogOpen) {
      if (matchesShortcut(key, "escape")) {
        controller.closeModelDialog()
        return true
      }
      return false
    }

    if (state.loginDialog.open) {
      if (matchesShortcut(key, "escape")) {
        controller.closeLoginDialog()
        return true
      }
      return false
    }

    if (matchesShortcut(key, "alt+m") || matchesShortcut(key, "shift+tab")) {
      controller.cycleMode()
      return true
    }

    if (matchesShortcut(key, "ctrl+t")) {
      controller.toggleThinking()
      return true
    }

    if (matchesShortcut(key, "ctrl+o")) {
      controller.toggleTools()
      return true
    }

    return false
  }
}

export function createView(controller: TuiController): (frame: Frame) => void {
  let markdown: ReturnType<typeof createMarkdown> | null = null
  let highlightedApprovalAction: ApprovalOutcome = "allowed-once"
  let highlightedSessionId = ""
  let highlightedQuestionOption = ""
  let highlightedMode = "workspace-write"
  let highlightedModel = ""
  let highlightedLoginOption = "oauth"
  let apiKeyBuffer = ""

  return (frame: Frame) => {
    markdown ??= createMarkdown(frame.styles, frame.theme)
    const md = markdown
    const state = controller.getState()
    const now = frame.time

    const muted = frame.styles.style({ fg: COLORS.muted })
    const accent = frame.styles.style({ fg: COLORS.accent, bold: true })
    const accentSoft = frame.styles.style({ fg: COLORS.accentSoft })
    const good = frame.styles.style({ fg: COLORS.green })
    const warn = frame.styles.style({ fg: COLORS.amber })
    const danger = frame.styles.style({ fg: COLORS.red, bold: true })
    const thinkingStyle = frame.styles.style({ fg: COLORS.purple, italic: true })
    const thinkingDim = frame.styles.style({ fg: COLORS.muted, italic: true })
    const bold = frame.styles.style({ bold: true })

    const totalCols = Math.max(20, frame.rect.columns)
    const contentCols = Math.max(16, totalCols - 4)
    const spin = SPINNER[Math.floor(now / 80) % SPINNER.length] ?? "⠋"
    const hasModal =
      state.pendingApprovals.length > 0 ||
      state.pendingQuestions.length > 0 ||
      state.sessionsDialogOpen ||
      state.modeDialogOpen ||
      state.modelDialogOpen ||
      state.loginDialog.open

    if (!state.loginDialog.open || state.loginDialog.step !== "api-key") {
      apiKeyBuffer = ""
    }

    Textarea.Root(
      frame,
      {
        id: "prompt-input",
        label: "Prompt",
        value: state.draft,
        placeholder: hasModal
          ? "Respond to the active dialog..."
          : "Ask DeepSeek Harness anything · /help for commands",
        onValueChange: (value) => {
          controller.setDraft(value)
        },
        onSubmit: (value) => {
          if (hasModal) return
          const trimmed = value.trim()
          if (!trimmed) return
          controller.submitInput(trimmed)
        },
      },
      (root) => {
        const inputRows = Math.min(5, Math.max(1, root.api.rows(Math.max(10, contentCols - 2))))
        const [header, transcript, rule, inputArea, footer] = split(frame.rect, "rows", [
          2,
          -1,
          1,
          inputRows,
          1,
        ])
        if (!header || !transcript || !rule || !inputArea || !footer) return

        // ── Header Bar ──────────────────────────────────────────────────────
        let hx = text(frame, 2, header.y, "◆ dsh-tui", accent)
        if (state.connectionMode) {
          hx = text(
            frame,
            hx + 1,
            header.y,
            `[${state.connectionMode}]`,
            state.mock ? warn : state.connectionMode.startsWith("attached:") ? good : muted,
          )
        }
        const modeTag = state.planMode
          ? "PLAN"
          : state.permissionMode === "danger-full-access"
            ? "full-access"
            : state.permissionMode
        hx = text(frame, hx + 2, header.y, state.model, accentSoft)
        hx = text(frame, hx + 2, header.y, `[${modeTag}]`, state.planMode ? thinkingStyle : state.permissionMode === "danger-full-access" ? warn : muted)
        hx = text(frame, hx + 2, header.y, `session:${shortId(state.sessionId)}`, muted)

        const statusBadge =
          state.connection === "connecting"
            ? { label: `${spin} connecting`, style: warn }
            : state.connection === "error"
              ? { label: "✕ error", style: danger }
              : state.connection === "closed"
                ? { label: "○ closed", style: muted }
                : state.sessionStatus === "running"
                  ? { label: `${spin} running`, style: accent }
                  : { label: "● ready", style: good }

        const tokenText = formatTokens(state.tokens.total)
        const rightText = `${statusBadge.label}  ${tokenText}`
        const rightX = Math.max(hx + 2, totalCols - rightText.length - 2)
        if (rightX + statusBadge.label.length < totalCols) {
          const afterStatus = text(frame, rightX, header.y, statusBadge.label, statusBadge.style)
          text(frame, afterStatus + 2, header.y, tokenText, muted)
        }

        const subHeader = truncate(`cwd: ${state.cwd}`, contentCols)
        text(frame, 2, header.y + 1, subHeader, muted)

        // ── Divider + Prompt Input (drawn before ScrollArea so input gets initial focus) ──
        text(frame, 0, rule.y, "─".repeat(totalCols), muted)
        text(frame, 2, inputArea.y, "❯", accent)
        Textarea.Field(root, {
          x: 4,
          y: inputArea.y,
          columns: Math.max(10, contentCols - 2),
          rows: inputRows,
        })

        // ── Transcript Lines ────────────────────────────────────────────────
        const lines: Line[] = []
        if (state.entries.length === 0) {
          lines.push([])
          lines.push([
            { text: "DeepSeek Harness TUI ", style: accent },
            { text: state.mock ? "(mock demo mode)" : `(${state.provider}/${state.model})`, style: muted },
          ])
          lines.push([
            {
              text: "Type a prompt below and press Enter. Use /help for commands, Ctrl+T for thinking, Ctrl+O for tools.",
              style: muted,
            },
          ])
          if (state.mock) {
            lines.push([
              {
                text: "Demo tip: include 'run' or 'test' in your prompt to trigger an interactive approval modal.",
                style: accentSoft,
              },
            ])
          }
          lines.push([])
        } else {
          let hiddenToolCount = 0
          const flushHiddenTools = (): void => {
            if (hiddenToolCount > 0) {
              lines.push([
                {
                  text: `▸ ${hiddenToolCount} tool call${hiddenToolCount === 1 ? "" : "s"} hidden (Ctrl+O to expand)`,
                  style: muted,
                },
              ])
              lines.push([])
              hiddenToolCount = 0
            }
          }

          for (const entry of state.entries) {
            if (entry.kind !== "tool") {
              flushHiddenTools()
            }

            switch (entry.kind) {
              case "user": {
                const wrapped = wrap(entry.text, Math.max(10, contentCols - 2))
                wrapped.forEach((line, idx) => {
                  lines.push([
                    { text: idx === 0 ? "❯ " : "  ", style: accent },
                    { text: line, style: bold },
                  ])
                })
                lines.push([])
                break
              }

              case "tool": {
                if (!state.showTools) {
                  hiddenToolCount += 1
                  break
                }
                const { call } = entry
                const icon =
                  call.status === "running"
                    ? { text: `${spin} `, style: accent }
                    : call.status === "done"
                      ? { text: "✓ ", style: good }
                      : { text: "✕ ", style: danger }
                const argPreview = call.arguments
                  ? ` ${compactArgs(call.arguments, contentCols - call.name.length - 6)}`
                  : ""
                lines.push([
                  icon,
                  { text: call.name, style: bold },
                  { text: argPreview, style: muted },
                ])
                if (call.output) {
                  const outLines = call.output.split("\n").slice(0, 6)
                  for (const outLine of outLines) {
                    lines.push([
                      { text: "  │ ", style: muted },
                      {
                        text: truncate(outLine, Math.max(10, contentCols - 4)),
                        style: call.status === "error" ? danger : muted,
                      },
                    ])
                  }
                  if (call.output.split("\n").length > 6) {
                    lines.push([{ text: "  │ … (truncated)", style: muted }])
                  }
                }
                lines.push([])
                break
              }

              case "assistant": {
                if (entry.reasoning) {
                  if (state.showThinking) {
                    lines.push([{ text: "┆ thinking", style: thinkingStyle }])
                    for (const rLine of wrap(entry.reasoning, Math.max(10, contentCols - 3))) {
                      lines.push([
                        { text: "┆ ", style: thinkingStyle },
                        { text: rLine, style: thinkingDim },
                      ])
                    }
                    lines.push([])
                  } else {
                    lines.push([
                      { text: "▸ reasoning hidden (Ctrl+T to expand)", style: thinkingDim },
                    ])
                    lines.push([])
                  }
                }
                if (entry.text) {
                  lines.push(...md.lines(entry.text, contentCols))
                }
                if (entry.interrupted) {
                  lines.push([{ text: "[interrupted]", style: warn }])
                }
                lines.push([])
                break
              }

              case "subagent": {
                const subIcon =
                  entry.status === "running"
                    ? { text: `${spin} `, style: accent }
                    : entry.status === "ok"
                      ? { text: "✓ ", style: good }
                      : { text: "✕ ", style: danger }
                lines.push([
                  { text: "↳ subagent ", style: muted },
                  subIcon,
                  { text: shortId(entry.childSessionId, 18), style: bold },
                  {
                    text: entry.stopReason ? ` (${entry.stopReason})` : "",
                    style: muted,
                  },
                ])
                if (entry.summary) {
                  lines.push([
                    { text: "  ", style: muted },
                    { text: truncate(entry.summary.replace(/\s+/g, " "), contentCols - 2), style: muted },
                  ])
                }
                lines.push([])
                break
              }

              case "system": {
                const style =
                  entry.level === "error" ? danger : entry.level === "warn" ? warn : muted
                if (entry.text.includes("\n") && entry.level === "info") {
                  lines.push(...md.lines(entry.text, contentCols))
                } else {
                  for (const sLine of wrap(entry.text, contentCols)) {
                    lines.push([{ text: sLine, style }])
                  }
                }
                lines.push([])
                break
              }
            }
          }
          flushHiddenTools()
        }

        ScrollArea.Root(
          frame,
          { id: "transcript", label: "Transcript", total: lines.length, stickToEnd: true },
          (area) =>
            ScrollArea.Viewport(area, { ...transcript, x: 2, columns: contentCols + 1 }, (viewport) =>
              drawLines(frame, viewport.rect, lines, viewport.api.offset()),
            ),
        )

        // ── Footer Status / Hints ───────────────────────────────────────────
        if (state.sessionStatus === "running") {
          const x = text(frame, 2, footer.y, `${spin} Running`, accent)
          const hint = ` · ctrl+t thinking:${state.showThinking ? "on" : "off"} · ctrl+o tools:${state.showTools ? "on" : "off"} · ctrl+c quit`
          text(frame, x, footer.y, truncate(hint, Math.max(0, totalCols - x - 2)), muted)
        } else if (state.statusMessage) {
          text(frame, 2, footer.y, truncate(state.statusMessage, contentCols), muted)
        } else {
          const hint =
            "enter send · alt+m mode · ctrl+t thinking · ctrl+o tools · /help · ctrl+c quit"
          text(frame, 2, footer.y, truncate(hint, contentCols), muted)
        }

        // ── Approval Request Modal ──────────────────────────────────────────
        const approval = state.pendingApprovals[0]
        Dialog.Root(
          frame,
          {
            id: "approval-dialog",
            open: approval !== undefined,
            title: approval ? ` Tool Approval: ${approval.toolName} ` : "",
            keys: (key) => {
              if (!approval) return false
              if (matchesShortcut(key, "y") || matchesShortcut(key, "shift+y")) {
                controller.resolveApproval(approval.id, "allowed-once")
                return true
              }
              if (matchesShortcut(key, "n") || matchesShortcut(key, "shift+n")) {
                controller.resolveApproval(approval.id, "rejected")
                return true
              }
              if (matchesShortcut(key, "c") || matchesShortcut(key, "shift+c")) {
                controller.resolveApproval(approval.id, "cancelled")
                return true
              }
              return false
            },
            onOpenChange: (open) => {
              if (!open && approval) {
                controller.resolveApproval(approval.id, "cancelled")
              }
            },
          },
          (dialogRoot) =>
            Dialog.Content(
              dialogRoot,
              center(frame.rect, Math.min(64, totalCols - 4), 11),
              (content) => {
                if (!approval) return
                const { x, y, columns } = content.rect
                const innerWidth = Math.max(10, columns - 2)
                text(
                  frame,
                  x + 1,
                  y,
                  truncate(`Tool: ${approval.toolName}${approval.callId ? ` (${approval.callId})` : ""}`, innerWidth),
                  bold,
                )
                const reasonText = approval.reason ?? "This tool call requires your approval."
                const reasonLines = wrap(reasonText, innerWidth).slice(0, 2)
                reasonLines.forEach((line, idx) => {
                  text(frame, x + 1, y + 1 + idx, line, muted)
                })
                const approvalItems: { value: ApprovalOutcome; label: string }[] = [
                  { value: "allowed-once", label: "[y] Allow once" },
                  { value: "rejected", label: "[n] Reject" },
                  { value: "cancelled", label: "[c] Cancel" },
                ]
                Listbox.Root(
                  frame,
                  {
                    id: "approval-actions",
                    label: "Approval Decision",
                    items: approvalItems,
                    typeahead: false,
                    highlighted: highlightedApprovalAction,
                    onHighlight: (value) => {
                      highlightedApprovalAction = value as ApprovalOutcome
                    },
                    onValueChange: (value) => {
                      controller.resolveApproval(approval.id, value as ApprovalOutcome)
                    },
                  },
                  (menu) => Listbox.Content(menu, { ...content.rect, y: y + 4, rows: 3 }),
                )
                text(
                  frame,
                  x + 1,
                  y + 8,
                  truncate("y allow · n reject · c/esc cancel · ↑↓ + enter", innerWidth),
                  muted,
                )
              },
            ),
        )

        // ── User Question Modal ─────────────────────────────────────────────
        const questionReq = approval === undefined ? state.pendingQuestions[0] : undefined
        const firstQuestion = questionReq?.questions[0]
        Dialog.Root(
          frame,
          {
            id: "question-dialog",
            open: questionReq !== undefined && firstQuestion !== undefined,
            title: firstQuestion?.header ? ` ${firstQuestion.header} ` : " Question ",
            onOpenChange: (open) => {
              if (!open && questionReq) {
                controller.resolveQuestion(questionReq.requestId, { cancelled: true })
              }
            },
          },
          (dialogRoot) =>
            Dialog.Content(
              dialogRoot,
              center(frame.rect, Math.min(64, totalCols - 4), 11),
              (content) => {
                if (!questionReq || !firstQuestion) return
                const { x, y, columns } = content.rect
                const innerWidth = Math.max(10, columns - 2)
                const qLines = wrap(firstQuestion.question, innerWidth).slice(0, 2)
                qLines.forEach((line, idx) => {
                  text(frame, x + 1, y + idx, line, bold)
                })
                const options =
                  firstQuestion.options && firstQuestion.options.length > 0
                    ? firstQuestion.options.map((opt) => ({
                        value: opt.label,
                        label: opt.description ? `${opt.label} — ${opt.description}` : opt.label,
                      }))
                    : [
                        { value: "Yes", label: "Yes" },
                        { value: "No", label: "No" },
                      ]
                if (!options.some((o) => o.value === highlightedQuestionOption)) {
                  highlightedQuestionOption = options[0]?.value ?? ""
                }
                Listbox.Root(
                  frame,
                  {
                    id: "question-options",
                    label: "Options",
                    items: options,
                    highlighted: highlightedQuestionOption,
                    onHighlight: (value) => {
                      highlightedQuestionOption = value
                    },
                    onValueChange: (value) => {
                      controller.resolveQuestion(questionReq.requestId, {
                        answers: [{ id: firstQuestion.id, selected: [value] }],
                      })
                    },
                  },
                  (menu) => Listbox.Content(menu, { ...content.rect, y: y + 3, rows: 4 }),
                )
                text(frame, x + 1, y + 8, truncate("↑↓ choose · enter answer · esc cancel", innerWidth), muted)
              },
            ),
        )

        // ── Sessions Switcher Modal ─────────────────────────────────────────
        const showSessions =
          approval === undefined && questionReq === undefined && state.sessionsDialogOpen
        Dialog.Root(
          frame,
          {
            id: "sessions-dialog",
            open: showSessions,
            title: " Sessions ",
            onOpenChange: (open) => {
              if (!open) controller.closeSessionsDialog()
            },
          },
          (dialogRoot) =>
            Dialog.Content(
              dialogRoot,
              center(frame.rect, Math.min(60, totalCols - 4), 10),
              (content) => {
                if (!showSessions) return
                const { x, y, columns } = content.rect
                const innerWidth = Math.max(10, columns - 2)
                const items = state.sessions.map((s) => ({
                  value: s.id,
                  label: `${s.id === state.sessionId ? "● " : "  "}${s.title ? `${s.title} (${shortId(s.id, 12)})` : s.id} · ${s.turnCount} turns`,
                }))
                if (!items.some((i) => i.value === highlightedSessionId)) {
                  highlightedSessionId = state.sessionId
                }
                Listbox.Root(
                  frame,
                  {
                    id: "sessions-list",
                    label: "Sessions",
                    items,
                    highlighted: highlightedSessionId,
                    onHighlight: (value) => {
                      highlightedSessionId = value
                    },
                    onValueChange: (value) => {
                      controller.selectSession(value)
                    },
                  },
                  (menu) => Listbox.Content(menu, { ...content.rect, y, rows: 6 }),
                )
                text(frame, x + 1, y + 7, truncate("↑↓ select · enter switch · esc close", innerWidth), muted)
              },
            ),
        )

        // ── Mode Switcher Modal (/mode) ─────────────────────────────────────
        const showMode =
          approval === undefined &&
          questionReq === undefined &&
          !showSessions &&
          state.modeDialogOpen
        Dialog.Root(
          frame,
          {
            id: "mode-dialog",
            open: showMode,
            title: " Switch Mode ",
            onOpenChange: (open) => {
              if (!open) controller.closeModeDialog()
            },
          },
          (dialogRoot) =>
            Dialog.Content(
              dialogRoot,
              center(frame.rect, Math.min(62, totalCols - 4), 10),
              (content) => {
                if (!showMode) return
                const { x, y, columns } = content.rect
                const innerWidth = Math.max(10, columns - 2)
                const modeItems: { value: PermissionMode | "plan"; label: string }[] = [
                  {
                    value: "workspace-write",
                    label: `${state.permissionMode === "workspace-write" && !state.planMode ? "● " : "  "}workspace-write — edit workspace, ask approvals`,
                  },
                  {
                    value: "read-only",
                    label: `${state.permissionMode === "read-only" && !state.planMode ? "● " : "  "}read-only — inspect only, ask approvals`,
                  },
                  {
                    value: "danger-full-access",
                    label: `${state.permissionMode === "danger-full-access" && !state.planMode ? "● " : "  "}danger-full-access — full access, auto-approve`,
                  },
                  {
                    value: "plan",
                    label: `${state.planMode ? "● " : "  "}plan — toggle plan mode (/plan)`,
                  },
                ]
                Listbox.Root(
                  frame,
                  {
                    id: "mode-list",
                    label: "Mode",
                    items: modeItems,
                    typeahead: false,
                    highlighted: highlightedMode,
                    onHighlight: (value) => {
                      highlightedMode = value
                    },
                    onValueChange: (value) => {
                      controller.selectMode(value as PermissionMode | "plan")
                    },
                  },
                  (menu) => Listbox.Content(menu, { ...content.rect, y, rows: 5 }),
                )
                text(frame, x + 1, y + 7, truncate("↑↓ select · enter apply · esc close", innerWidth), muted)
              },
            ),
        )

        // ── Model Switcher Modal (/model) ───────────────────────────────────
        const showModel =
          approval === undefined &&
          questionReq === undefined &&
          !showSessions &&
          !showMode &&
          state.modelDialogOpen
        Dialog.Root(
          frame,
          {
            id: "model-dialog",
            open: showModel,
            title: " Switch Model ",
            onOpenChange: (open) => {
              if (!open) controller.closeModelDialog()
            },
          },
          (dialogRoot) =>
            Dialog.Content(
              dialogRoot,
              center(frame.rect, Math.min(64, totalCols - 4), 11),
              (content) => {
                if (!showModel) return
                const { x, y, columns } = content.rect
                const innerWidth = Math.max(10, columns - 2)
                const currentKey = `${state.provider}/${state.model}`
                const items = MODEL_PRESETS.map((p) => ({
                  value: p.value,
                  label: `${p.value === currentKey ? "● " : "  "}${p.label}`,
                }))
                if (!items.some((i) => i.value === highlightedModel)) {
                  highlightedModel = items.find((i) => i.value === currentKey)?.value ?? items[0]?.value ?? ""
                }
                Listbox.Root(
                  frame,
                  {
                    id: "model-list",
                    label: "Model",
                    items,
                    typeahead: false,
                    highlighted: highlightedModel,
                    onHighlight: (value) => {
                      highlightedModel = value
                    },
                    onValueChange: (value) => {
                      const preset = MODEL_PRESETS.find((p) => p.value === value)
                      if (preset) {
                        controller.selectModel(preset.provider, preset.model)
                      }
                    },
                  },
                  (menu) => Listbox.Content(menu, { ...content.rect, y, rows: 6 }),
                )
                text(frame, x + 1, y + 8, truncate("↑↓ select · enter switch · esc close", innerWidth), muted)
              },
            ),
        )

        // ── Login Modal (/login) ────────────────────────────────────────────
        const login = state.loginDialog
        const showLogin =
          approval === undefined &&
          questionReq === undefined &&
          !showSessions &&
          !showMode &&
          !showModel &&
          login.open
        Dialog.Root(
          frame,
          {
            id: "login-dialog",
            open: showLogin,
            title:
              login.open && login.step === "api-key"
                ? " Enter DeepSeek API Key "
                : login.open && login.step === "oauth-waiting"
                  ? " DeepSeek Account Sign-In "
                  : " Login / Authentication ",
            keys: (key) => {
              if (!login.open) return false
              if (login.step === "api-key") {
                if (key.name === "escape") {
                  apiKeyBuffer = ""
                  controller.closeLoginDialog()
                  return true
                }
                if (key.name === "enter") {
                  const secret = apiKeyBuffer
                  apiKeyBuffer = ""
                  controller.submitApiKey(secret)
                  return true
                }
                if (key.name === "backspace") {
                  apiKeyBuffer = apiKeyBuffer.slice(0, -1)
                  return true
                }
                if (key.name === "paste" && key.text) {
                  apiKeyBuffer += key.text.replace(/[\r\n]/g, "")
                  return true
                }
                if (key.name === "char" && !key.ctrl && !key.alt && key.text) {
                  apiKeyBuffer += key.text
                  return true
                }
                return true
              }
              if (login.step === "oauth-waiting") {
                if (key.name === "escape") {
                  controller.closeLoginDialog()
                  return true
                }
                return true
              }
              return false
            },
            onOpenChange: (open) => {
              if (!open) {
                apiKeyBuffer = ""
                controller.closeLoginDialog()
              }
            },
          },
          (dialogRoot) =>
            Dialog.Content(
              dialogRoot,
              center(frame.rect, Math.min(68, totalCols - 4), 13),
              (content) => {
                if (!showLogin || !login.open) return
                const { x, y, columns } = content.rect
                const innerWidth = Math.max(10, columns - 2)

                if (login.step === "menu") {
                  const acctStatus = login.accountSignedIn ? "signed in" : "not signed in"
                  const keyStatus = login.apiKeyConfigured
                    ? `configured (${login.apiKeySource})`
                    : "not set"
                  text(
                    frame,
                    x + 1,
                    y,
                    truncate(`Account: ${acctStatus}  ·  API Key: ${keyStatus}`, innerWidth),
                    muted,
                  )
                  const items: { value: string; label: string }[] = [
                    {
                      value: "oauth",
                      label: "DeepSeek Account (Subscription / Google OAuth)",
                    },
                    {
                      value: "api-key",
                      label: "DeepSeek API Key (sk-...)",
                    },
                  ]
                  if (login.accountSignedIn) {
                    items.push({
                      value: "use-account",
                      label: "Use DeepSeek Account (deepseek-account)",
                    })
                  }
                  if (login.apiKeyConfigured) {
                    items.push({
                      value: "use-api-key",
                      label: "Use DeepSeek API Key (deepseek-official)",
                    })
                  }
                  if (login.accountSignedIn) {
                    items.push({
                      value: "sign-out",
                      label: "Sign out of DeepSeek Account",
                    })
                  }
                  if (!items.some((i) => i.value === highlightedLoginOption)) {
                    highlightedLoginOption = items[0]?.value ?? "oauth"
                  }
                  Listbox.Root(
                    frame,
                    {
                      id: "login-options",
                      label: "Login Options",
                      items,
                      typeahead: false,
                      highlighted: highlightedLoginOption,
                      onHighlight: (value) => {
                        highlightedLoginOption = value
                      },
                      onValueChange: (value) => {
                        if (value === "oauth") controller.startOAuthLogin()
                        else if (value === "api-key") controller.startApiKeyLogin()
                        else if (value === "use-account") controller.useLoginProvider("deepseek-account")
                        else if (value === "use-api-key") controller.useLoginProvider("deepseek-official")
                        else if (value === "sign-out") controller.signOutAccount()
                      },
                    },
                    (menu) => Listbox.Content(menu, { ...content.rect, y: y + 2, rows: 6 }),
                  )
                  if (login.error) {
                    text(frame, x + 1, y + 9, truncate(login.error, innerWidth), danger)
                  }
                  text(frame, x + 1, y + 10, truncate("↑↓ select · enter choose · esc close", innerWidth), muted)
                  return
                }

                if (login.step === "api-key") {
                  text(
                    frame,
                    x + 1,
                    y,
                    truncate("Paste or type your DEEPSEEK_API_KEY (saved to ~/.dsh/.credentials.yaml, 0600):", innerWidth),
                    muted,
                  )
                  const masked = maskSecret(apiKeyBuffer)
                  const visibleMasked =
                    masked.length > innerWidth - 4
                      ? `…${masked.slice(-(innerWidth - 5))}`
                      : masked
                  text(frame, x + 1, y + 2, `❯ ${visibleMasked}▍`, bold)
                  if (login.error) {
                    text(frame, x + 1, y + 4, truncate(login.error, innerWidth), danger)
                  }
                  text(frame, x + 1, y + 10, truncate("enter save · backspace delete · esc cancel", innerWidth), muted)
                  return
                }

                // step === "oauth-waiting"
                text(frame, x + 1, y, `${spin} Waiting for browser sign-in...`, accent)
                if (login.authorizeUrl) {
                  text(frame, x + 1, y + 2, "If the browser did not open, visit:", muted)
                  const urlLines = wrap(login.authorizeUrl, innerWidth).slice(0, 5)
                  urlLines.forEach((line, idx) => {
                    text(frame, x + 1, y + 3 + idx, line, accentSoft)
                  })
                } else {
                  text(frame, x + 1, y + 2, "Contacting platform.deepseek.com...", muted)
                }
                text(frame, x + 1, y + 10, truncate("esc cancel sign-in", innerWidth), muted)
              },
            ),
        )
      },
    )
  }
}
