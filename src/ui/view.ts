import {
  center,
  createMarkdown,
  definePrimitive,
  Dialog,
  drawBox,
  drawLines,
  fill,
  type Frame,
  type Key,
  type Line,
  Listbox,
  matchesShortcut,
  paint,
  type PrimitiveContext,
  type RootProps,
  ScrollArea,
  split,
  Textarea,
  text,
  truncate,
  wrap,
} from "tui"
import { maskSecret } from "../auth/index.ts"
import { formatBytes } from "../input/index.ts"
import type { ApprovalOutcome, SdkUserQuestionResult } from "../protocol/index.ts"
import {
  filterDrawerItems,
  filterSlashCommands,
  type BelowPromptDrawer,
  type BelowPromptDrawerItem,
  type PermissionMode,
  type TuiState,
} from "../state/index.ts"
import { COLORS } from "./theme.ts"

const MAX_AUTOCOMPLETE_ROWS = 8

interface AutocompleteProps extends RootProps {
  open: boolean
  title: string
  onKey: (key: Key) => boolean
}

const AutocompletePopup = definePrimitive({
  name: "command-autocomplete",
  raised: true,
  state: (_ctx: PrimitiveContext<AutocompleteProps>) => ({}),
  api: () => ({}),
  slots: (slot, Root) => {
    const Content = slot("content", {
      trap: { modal: false },
      present: (part) => part.props.open,
      keysFirst: (key, part) => part.props.onKey(key),
      decorate: (part) => {
        paint(part.frame, part.rect, part.style)
        return drawBox(part.frame.cells, part.rect, {
          title: part.props.title,
          border: part.glyphs.border === "none" ? "single" : part.glyphs.border,
          style: part.frame.styles.style(part.theme.border),
          titleStyle: part.frame.styles.style(part.theme.primary),
        })
      },
    })
    return { Root, Content }
  },
})

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

interface InlineDrawerLayerProps extends RootProps {
  open: boolean
  onKey: (key: Key) => boolean
}

const InlineDrawerLayer = definePrimitive({
  name: "inline-list-drawer",
  raised: false,
  state: (_ctx: PrimitiveContext<InlineDrawerLayerProps>) => ({}),
  api: () => ({}),
  slots: (slot, Root) => {
    const Content = slot("content", {
      trap: { modal: true },
      present: (part) => part.props.open,
      keysFirst: (key, part) => part.props.onKey(key),
    })
    return { Root, Content }
  },
})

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
  closeDrawer(): void
  setDrawerFilter(filter: string): void
  moveDrawerSelection(delta: -1 | 1): void
  activateDrawerItem(drawer: BelowPromptDrawer, item: BelowPromptDrawerItem): void
  pasteFromClipboard?(): void
  handleBracketedPaste?(pastedText: string, previousDraft: string): void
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

function extractPastedSlice(previous: string, next: string): string {
  if (!previous) return next
  let prefix = 0
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < previous.length - prefix &&
    suffix < next.length - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return next.slice(prefix, next.length - suffix)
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

    if (state.drawer !== null && matchesShortcut(key, "escape")) {
      controller.closeDrawer()
      return true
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

    if (matchesShortcut(key, "ctrl+v")) {
      controller.pasteFromClipboard?.()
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
  let autocompleteIndex = 0
  let autocompleteLastQuery = ""
  let autocompleteDismissedDraft: string | null = null
  // Prompt history browsing state (-1 = not browsing history)
  let historyCursor = -1
  let historySavedDraft = ""
  let textareaApi: { setValue: (v: string) => void } | null = null

  return (frame: Frame) => {
    markdown ??= createMarkdown(frame.styles, frame.theme)
    const md = markdown
    const state = controller.getState()
    const now = frame.time

    const muted = frame.styles.style({ fg: COLORS.muted })
    const keyBright = frame.styles.style({ fg: COLORS.keyBright, bold: true })
    const raisedSurface = frame.styles.style({ bg: COLORS.raised })
    const raisedCaret = frame.styles.style({ fg: COLORS.accent, bg: COLORS.raised, bold: true })
    const accent = frame.styles.style({ fg: COLORS.accent, bold: true })
    const accentSoft = frame.styles.style({ fg: COLORS.accentSoft })
    const highlightStyle = frame.styles.style(frame.theme.highlight)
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
        style: { bg: COLORS.raised },
        value: state.draft,
        placeholder: hasModal
          ? "Respond to the active dialog..."
          : "Ask DeepSeek Harness anything · /help for commands",
        onValueChange: (value, details) => {
          const previousDraft = state.draft
          if (details.reason !== "imperative") {
            historyCursor = -1
          }
          controller.setDraft(value)
          if (details.reason === "paste" && controller.handleBracketedPaste) {
            const pasted = extractPastedSlice(previousDraft, value)
            if (pasted) {
              controller.handleBracketedPaste(pasted, previousDraft)
            }
          }
        },
        onKey: (key) => {
          if (hasModal) return false
          if (matchesShortcut(key, "ctrl+v")) {
            controller.pasteFromClipboard?.()
            return true
          }
          const plain = !key.ctrl && !key.alt && !key.shift
          if (!plain) return false
          const history = state.inputHistory
          if (history.length === 0) return false

          if (key.name === "up") {
            if (historyCursor === -1) {
              historySavedDraft = state.draft
              historyCursor = history.length - 1
            } else if (historyCursor > 0) {
              historyCursor -= 1
            }
            const entry = history[historyCursor]
            if (entry !== undefined) {
              autocompleteDismissedDraft = entry
              textareaApi?.setValue(entry)
              controller.setDraft(entry)
            }
            return true
          }

          if (key.name === "down" && historyCursor !== -1) {
            if (historyCursor < history.length - 1) {
              historyCursor += 1
              const entry = history[historyCursor]
              if (entry !== undefined) {
                autocompleteDismissedDraft = entry
                textareaApi?.setValue(entry)
                controller.setDraft(entry)
              }
            } else {
              historyCursor = -1
              const restored = historySavedDraft
              historySavedDraft = ""
              autocompleteDismissedDraft = restored.startsWith("/") ? restored : null
              textareaApi?.setValue(restored)
              controller.setDraft(restored)
            }
            return true
          }

          return false
        },
        onSubmit: (value) => {
          if (hasModal) return
          const trimmed = value.trim()
          if (!trimmed && state.pendingAttachments.length === 0) return
          historyCursor = -1
          historySavedDraft = ""
          controller.submitInput(trimmed)
        },
      },
      (root) => {
        textareaApi = root.api
        const inputRows = Math.min(5, Math.max(1, root.api.rows(Math.max(10, contentCols - 6))))
        const promptCardRows = inputRows + 2 // 1-row top & bottom vertical padding inside raised card
        const maxDrawerItems = 7
        const filteredDrawerItems = state.drawer ? filterDrawerItems(state.drawer) : []
        const drawerVisibleItems = state.drawer
          ? Math.max(1, Math.min(maxDrawerItems, filteredDrawerItems.length))
          : 0
        // 1 title/search header + visible items + optional 1 hint row
        const drawerRows = state.drawer
          ? Math.min(
              Math.max(0, frame.rect.rows - promptCardRows - 6),
              1 + drawerVisibleItems + (state.drawer.hint ? 1 : 0),
            )
          : 0
        const attachRows = state.pendingAttachments.length > 0 ? 1 : 0
        const [header, transcript, attachBar, promptCard, drawerArea, footer] = split(
          frame.rect,
          "rows",
          [2, -1, attachRows, promptCardRows, drawerRows, 1],
        )
        if (!header || !transcript || !attachBar || !promptCard || !drawerArea || !footer) return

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

        // ── Attachment Chips Bar (above divider when files/images queued) ───
        if (attachRows > 0 && state.pendingAttachments.length > 0) {
          const chips = state.pendingAttachments
            .map((a) => `📎 ${a.name} (${formatBytes(a.sizeBytes)})`)
            .join("  ")
          const barText = truncate(`${chips}  · /detach to clear`, contentCols)
          text(frame, 2, attachBar.y, barText, accentSoft)
        }

        // ── Raised Padded Prompt Card (drawn before ScrollArea so input gets initial focus) ──
        const cardRect = {
          x: 2,
          y: promptCard.y,
          columns: Math.max(16, totalCols - 4),
          rows: promptCardRows,
        }
        fill(frame.cells, cardRect, raisedSurface)
        text(frame, cardRect.x + 2, cardRect.y + 1, "›", raisedCaret)
        Textarea.Field(root, {
          x: cardRect.x + 4,
          y: cardRect.y + 1,
          columns: Math.max(10, cardRect.columns - 6),
          rows: inputRows,
        })

        // ── Slash-Command Autocomplete Popup (above prompt card) ────────────
        if (state.draft !== autocompleteDismissedDraft && autocompleteDismissedDraft !== null) {
          autocompleteDismissedDraft = null
        }
        const acMatches =
          !hasModal && state.draft !== autocompleteDismissedDraft
            ? filterSlashCommands(state.draft)
            : []
        if (state.draft !== autocompleteLastQuery) {
          autocompleteLastQuery = state.draft
          autocompleteIndex = 0
        }
        if (acMatches.length > 0 && autocompleteIndex >= acMatches.length) {
          autocompleteIndex = 0
        }
        const showAutocomplete = acMatches.length > 0 && promptCard.y >= 5
        const visibleCount = Math.min(
          MAX_AUTOCOMPLETE_ROWS,
          acMatches.length,
          Math.max(1, promptCard.y - 4),
        )
        const popupRows = visibleCount + 2 // top + bottom border
        const popupWidth = Math.min(72, totalCols - 4)
        const popupRect = {
          x: 2,
          y: Math.max(2, promptCard.y - popupRows),
          columns: popupWidth,
          rows: popupRows,
        }
        const moreLabel =
          acMatches.length > visibleCount
            ? ` Commands (${autocompleteIndex + 1}/${acMatches.length}) `
            : ` Commands (${acMatches.length}) `

        AutocompletePopup.Root(
          frame,
          {
            id: "slash-autocomplete",
            open: showAutocomplete,
            title: moreLabel,
            onKey: (key) => {
              if (!showAutocomplete || acMatches.length === 0) return false
              const plain = !key.ctrl && !key.alt && !key.shift
              if (key.name === "up" && plain) {
                autocompleteIndex = (autocompleteIndex - 1 + acMatches.length) % acMatches.length
                return true
              }
              if (key.name === "down" && plain) {
                autocompleteIndex = (autocompleteIndex + 1) % acMatches.length
                return true
              }
              if (key.name === "escape" && plain) {
                autocompleteDismissedDraft = state.draft
                return true
              }
              const selected = acMatches[autocompleteIndex]
              if (!selected) return false
              if (key.name === "tab" && plain) {
                const filled = selected.expectsArgs ? `${selected.name} ` : selected.name
                autocompleteDismissedDraft = filled
                root.api.setValue(filled)
                controller.setDraft(filled)
                return true
              }
              if (key.name === "enter" && plain) {
                if (selected.requiresArgs) {
                  const filled = `${selected.name} `
                  autocompleteDismissedDraft = filled
                  root.api.setValue(filled)
                  controller.setDraft(filled)
                } else {
                  root.api.setValue("")
                  controller.submitInput(selected.name)
                }
                return true
              }
              return false
            },
          },
          (acRoot) =>
            AutocompletePopup.Content(acRoot, popupRect, (content) => {
              if (!showAutocomplete) return
              const innerWidth = Math.max(12, content.rect.columns - 2)
              let start = 0
              if (autocompleteIndex >= visibleCount) {
                start = Math.min(
                  acMatches.length - visibleCount,
                  autocompleteIndex - visibleCount + 1,
                )
              }
              const cmdColWidth = 18
              for (let row = 0; row < visibleCount; row += 1) {
                const idx = start + row
                const cmd = acMatches[idx]
                if (!cmd) continue
                const isSelected = idx === autocompleteIndex
                const y = content.rect.y + row
                if (isSelected) {
                  paint(
                    frame,
                    { x: content.rect.x, y, columns: content.rect.columns, rows: 1 },
                    highlightStyle,
                  )
                }
                const nameCol = cmd.name.padEnd(cmdColWidth)
                const descMax = Math.max(8, innerWidth - cmdColWidth - 2)
                const desc = truncate(cmd.description, descMax)
                const prefix = isSelected ? "▸ " : "  "
                let cx = text(
                  frame,
                  content.rect.x + 1,
                  y,
                  prefix + nameCol,
                  isSelected ? highlightStyle : accent,
                )
                text(frame, cx, y, desc, isSelected ? highlightStyle : muted)
              }
            }),
        )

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

        // ── Below-Prompt Interactive Type-to-Filter Drawer ──────────────────
        const activeDrawer = !hasModal ? state.drawer : null
        const showDrawer = activeDrawer !== null && drawerArea.rows >= 2
        InlineDrawerLayer.Root(
          frame,
          {
            id: "inline-drawer",
            open: showDrawer,
            onKey: (key) => {
              if (!activeDrawer) return false
              if (matchesShortcut(key, "ctrl+c")) {
                controller.quit()
                return true
              }
              if (key.name === "escape") {
                if (activeDrawer.filter.length > 0) {
                  controller.setDrawerFilter("")
                } else {
                  controller.closeDrawer()
                }
                return true
              }
              if (key.name === "up" && !key.ctrl && !key.alt && !key.shift) {
                controller.moveDrawerSelection(-1)
                return true
              }
              if (key.name === "down" && !key.ctrl && !key.alt && !key.shift) {
                controller.moveDrawerSelection(1)
                return true
              }
              if (key.name === "backspace") {
                if (activeDrawer.filter.length > 0) {
                  controller.setDrawerFilter(activeDrawer.filter.slice(0, -1))
                }
                return true
              }
              const isSpace = key.name === "char" && !key.ctrl && !key.alt && key.text === " "
              if (key.name === "enter" || (isSpace && activeDrawer.filter.length === 0)) {
                const selected = filteredDrawerItems[activeDrawer.selectedIndex]
                if (selected) {
                  controller.activateDrawerItem(activeDrawer, selected)
                }
                return true
              }
              if (isSpace && activeDrawer.filter.length > 0) {
                controller.setDrawerFilter(`${activeDrawer.filter} `)
                return true
              }
              if (key.name === "paste" && key.text) {
                controller.setDrawerFilter(activeDrawer.filter + key.text.replace(/[\r\n]/g, ""))
                return true
              }
              if (key.name === "char" && !key.ctrl && !key.alt && key.text) {
                controller.setDrawerFilter(activeDrawer.filter + key.text)
                return true
              }
              return true
            },
          },
          (drawerRoot) =>
            InlineDrawerLayer.Content(drawerRoot, drawerArea, () => {
              if (!showDrawer || !activeDrawer) return
              const d = activeDrawer
              let dy = drawerArea.y
              let dx = text(frame, 2, dy, `↳ ${d.title}`, accent)
              if (d.subtitle) {
                dx = text(frame, dx + 1, dy, `(${d.subtitle})`, muted)
              }
              const searchDisplay = d.filter ? `Search: ${d.filter}▍` : "Search: type to filter…"
              dx = text(frame, dx + 2, dy, searchDisplay, d.filter ? accentSoft : muted)
              if (filteredDrawerItems.length > 0) {
                const counter = `${d.selectedIndex + 1}/${filteredDrawerItems.length}`
                const cx = Math.max(dx + 2, totalCols - counter.length - 2)
                if (cx + counter.length <= totalCols) {
                  text(frame, cx, dy, counter, muted)
                }
              }
              dy += 1

              const itemBudget = Math.max(0, drawerArea.rows - 1 - (d.hint ? 1 : 0))
              if (filteredDrawerItems.length === 0) {
                if (itemBudget > 0) {
                  const emptyText = d.filter
                    ? `(no matches for "${d.filter}")`
                    : (d.emptyMessage ?? "(none)")
                  text(frame, 4, dy, truncate(emptyText, Math.max(10, contentCols - 2)), muted)
                  dy += 1
                }
              } else {
                let start = 0
                if (d.selectedIndex >= itemBudget && itemBudget > 0) {
                  start = Math.min(
                    filteredDrawerItems.length - itemBudget,
                    d.selectedIndex - itemBudget + 1,
                  )
                }
                const shown = filteredDrawerItems.slice(start, start + itemBudget)
                shown.forEach((item, offset) => {
                  const isSelected = start + offset === d.selectedIndex
                  if (isSelected) {
                    paint(
                      frame,
                      { x: 2, y: dy, columns: Math.max(10, totalCols - 4), rows: 1 },
                      highlightStyle,
                    )
                  }
                  const icon =
                    item.status === "active"
                      ? { text: "● ", style: isSelected ? highlightStyle : accent }
                      : item.status === "enabled"
                        ? { text: "● ", style: isSelected ? highlightStyle : good }
                        : item.status === "disabled"
                          ? { text: "○ ", style: isSelected ? highlightStyle : muted }
                          : { text: "· ", style: isSelected ? highlightStyle : muted }
                  let ix = text(
                    frame,
                    3,
                    dy,
                    isSelected ? "▸ " : "  ",
                    isSelected ? highlightStyle : muted,
                  )
                  ix = text(frame, ix, dy, icon.text, icon.style)
                  ix = text(
                    frame,
                    ix,
                    dy,
                    item.label,
                    isSelected ? highlightStyle : item.status === "disabled" ? muted : bold,
                  )
                  if (item.detail) {
                    const avail = Math.max(0, totalCols - ix - 4)
                    if (avail > 4) {
                      text(
                        frame,
                        ix + 2,
                        dy,
                        truncate(item.detail, avail),
                        isSelected ? highlightStyle : muted,
                      )
                    }
                  }
                  dy += 1
                })
              }

              if (d.hint && dy < drawerArea.y + drawerArea.rows) {
                text(frame, 4, dy, truncate(d.hint, Math.max(10, contentCols - 2)), muted)
              }
            }),
        )

        // ── Two-Tone Telemetry Footer ───────────────────────────────────────
        let fx = 2
        if (state.sessionStatus === "running") {
          fx = text(frame, fx, footer.y, `${spin} Running`, accent)
          const elapsedSec =
            state.turnStartedAtMs !== null
              ? `${Math.max(0, (Date.now() - state.turnStartedAtMs) / 1000).toFixed(1)}s`
              : ""
          if (elapsedSec) {
            fx = text(frame, fx + 2, footer.y, elapsedSec, muted)
          }
          fx = text(frame, fx + 2, footer.y, "ctrl-c", keyBright)
          fx = text(frame, fx + 1, footer.y, "quit", muted)
        } else if (state.statusMessage) {
          fx = text(frame, fx, footer.y, truncate(state.statusMessage, Math.max(16, totalCols - 28)), muted)
        } else {
          const pairs: readonly [string, string][] = [
            ["enter", "send"],
            ["alt-m", "mode"],
            ["ctrl-v", "paste"],
            ["ctrl-c", "quit"],
          ]
          for (const [k, label] of pairs) {
            if (fx + k.length + label.length + 3 > totalCols - 24) break
            fx = text(frame, fx, footer.y, k, keyBright)
            fx = text(frame, fx + 1, footer.y, label, muted)
            fx += 2
          }
        }

        // Right-aligned live telemetry: tokens · tok/s · elapsed · fps
        const telemetryParts: string[] = []
        if (state.tokens.total > 0) {
          telemetryParts.push(`${state.tokens.total} tokens`)
        }
        if (state.lastTokPerSec !== null && state.lastTokPerSec > 0) {
          telemetryParts.push(`${state.lastTokPerSec.toFixed(1)} tok/s`)
        }
        if (state.lastTurnDurationMs !== null) {
          telemetryParts.push(`${(state.lastTurnDurationMs / 1000).toFixed(1)}s`)
        }
        if (frame.fps > 0 && frame.time > 500) {
          telemetryParts.push(`${Math.min(60, Math.round(frame.fps))} fps`)
        }
        if (telemetryParts.length > 0) {
          const telemetryStr = telemetryParts.join(" · ")
          const tx = totalCols - telemetryStr.length - 2
          if (tx > fx + 2) {
            text(frame, tx, footer.y, telemetryStr, muted)
          }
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
