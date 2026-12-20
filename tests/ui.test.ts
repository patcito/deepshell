import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestApp } from "tui"
import type { ApprovalOutcome, SdkUserQuestionResult } from "../src/protocol/index.ts"
import {
  createInitialState,
  parseLocalSlashCommand,
  reduceState,
  type TuiState,
} from "../src/state/index.ts"
import { createKeyHandler, createView, dshTheme, type TuiController } from "../src/ui/index.ts"

function setupUiTest() {
  let state: TuiState = createInitialState({
    sessionId: "sess-demo-01",
    cwd: "/workspace/demo",
    provider: "deepseek-official",
    model: "deepseek-v4-flash",
    mock: true,
  })
  state = reduceState(state, {
    type: "connected",
    serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.3.0-rc.4-mock" },
  })

  const submitted: string[] = []
  const resolvedApprovals: Array<{ id: string; outcome: ApprovalOutcome }> = []
  const resolvedQuestions: Array<{ requestId: string; result: SdkUserQuestionResult }> = []
  const selectedModes: string[] = []
  const selectedModels: string[] = []
  const submittedApiKeys: string[] = []
  const activatedDrawerItems: Array<{ kind: string; value: string }> = []
  let quitCalled = false

  const controller: TuiController = {
    getState: () => state,
    setDraft: (value) => {
      state = reduceState(state, { type: "set_draft", value })
    },
    submitInput: (value) => {
      submitted.push(value)
      state = reduceState(state, { type: "user_submitted", id: `u_${submitted.length}`, text: value })
    },
    resolveApproval: (id, outcome) => {
      resolvedApprovals.push({ id, outcome })
      state = reduceState(state, { type: "approval_resolved", id, outcome })
    },
    resolveQuestion: (requestId, result) => {
      resolvedQuestions.push({ requestId, result })
      state = reduceState(state, { type: "question_resolved", requestId, result })
    },
    selectSession: (sessionId) => {
      state = reduceState(state, { type: "switch_session", sessionId })
    },
    closeSessionsDialog: () => {
      state = reduceState(state, { type: "set_sessions_dialog", open: false })
    },
    selectMode: (mode) => {
      selectedModes.push(mode)
      if (mode === "plan") {
        state = reduceState(state, { type: "set_plan_mode", active: !state.planMode })
      } else {
        state = reduceState(state, { type: "set_permission_mode", mode })
      }
    },
    cycleMode: () => {
      const next = state.permissionMode === "workspace-write" ? "read-only" : "workspace-write"
      selectedModes.push(next)
      state = reduceState(state, { type: "set_permission_mode", mode: next })
    },
    closeModeDialog: () => {
      state = reduceState(state, { type: "set_mode_dialog", open: false })
    },
    selectModel: (provider, model) => {
      selectedModels.push(`${provider}/${model}`)
      state = reduceState(state, { type: "set_model", provider, model })
    },
    closeModelDialog: () => {
      state = reduceState(state, { type: "set_model_dialog", open: false })
    },
    startOAuthLogin: () => {
      state = reduceState(state, {
        type: "set_login_dialog",
        dialog: {
          open: true,
          step: "oauth-waiting",
          accountSignedIn: false,
          apiKeyConfigured: false,
          apiKeySource: "none",
          authorizeUrl: "https://platform.deepseek.com/dsh/authorize?id=demo",
        },
      })
    },
    startApiKeyLogin: () => {
      state = reduceState(state, {
        type: "set_login_dialog",
        dialog: {
          open: true,
          step: "api-key",
          accountSignedIn: false,
          apiKeyConfigured: false,
          apiKeySource: "none",
        },
      })
    },
    submitApiKey: (apiKey) => {
      submittedApiKeys.push(apiKey)
      state = reduceState(state, { type: "set_login_dialog", dialog: { open: false } })
    },
    useLoginProvider: (provider) => {
      state = reduceState(state, { type: "set_model", provider, model: "deepseek-flash" })
      state = reduceState(state, { type: "set_login_dialog", dialog: { open: false } })
    },
    signOutAccount: () => {
      state = reduceState(state, { type: "set_login_dialog", dialog: { open: false } })
    },
    closeLoginDialog: () => {
      state = reduceState(state, { type: "set_login_dialog", dialog: { open: false } })
    },
    closeDrawer: () => {
      state = reduceState(state, { type: "set_drawer", drawer: null })
    },
    setDrawerFilter: (filter) => {
      state = reduceState(state, { type: "drawer_set_filter", filter })
    },
    moveDrawerSelection: (delta) => {
      state = reduceState(state, { type: "drawer_move", delta })
    },
    activateDrawerItem: (drawer, item) => {
      activatedDrawerItems.push({ kind: drawer.kind, value: item.value })
      if (drawer.kind === "plugins" || drawer.kind === "mcp") {
        const nextItems = drawer.items.map((it) =>
          it.value === item.value
            ? {
                ...it,
                status: it.status === "enabled" ? ("disabled" as const) : ("enabled" as const),
              }
            : it,
        )
        state = reduceState(state, { type: "drawer_update_items", items: nextItems })
      } else {
        state = reduceState(state, { type: "set_drawer", drawer: null })
      }
    },
    toggleThinking: () => {
      state = reduceState(state, { type: "toggle_thinking" })
    },
    toggleTools: () => {
      state = reduceState(state, { type: "toggle_tools" })
    },
    quit: () => {
      quitCalled = true
    },
  }

  const app = createTestApp({
    columns: 100,
    rows: 30,
    theme: dshTheme,
    view: createView(controller),
    keys: createKeyHandler(controller),
  })

  return {
    app,
    getState: () => state,
    setState: (next: TuiState) => {
      state = next
      app.frame.redraw()
      app.settle()
    },
    submitted,
    resolvedApprovals,
    resolvedQuestions,
    selectedModes,
    selectedModels,
    submittedApiKeys,
    activatedDrawerItems,
    wasQuitCalled: () => quitCalled,
  }
}

describe("vercel-labs/tui view & interactions", () => {
  it("renders header, welcome state, submits prompts, and toggles thinking/tools", () => {
    const ctx = setupUiTest()
    const initialScreen = ctx.app.screen().join("\n")
    assert.match(initialScreen, /DeepShell/)
    assert.match(initialScreen, /\[mock\]/)
    assert.match(initialScreen, /deepseek-v4-flash/)
    assert.match(initialScreen, /ready/)

    // Type and submit a prompt
    ctx.app.type("Inspect protocol")
    ctx.app.press("enter")
    assert.deepEqual(ctx.submitted, ["Inspect protocol"])

    // Inject a tool call + assistant reply with reasoning
    let s = ctx.getState()
    s = reduceState(s, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: s.sessionId,
          event: {
            type: "tool/call",
            seq: 1,
            time: Date.now(),
            data: { turn: 1, step: 1, callId: "c1", name: "workspace_search", arguments: '{"q":"protocol"}' },
          },
        },
      },
    })
    s = reduceState(s, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: s.sessionId,
          event: {
            type: "assistant/message",
            seq: 2,
            time: Date.now(),
            data: {
              turn: 1,
              step: 1,
              message: {
                id: "a1",
                role: "assistant",
                content: [
                  { type: "reasoning", text: "Deep internal chain of thought" },
                  { type: "text", text: "Protocol looks clean." },
                ],
                source: { kind: "model", model: "deepseek-v4-flash" },
              },
              stream: [],
            },
          },
        },
      },
    })
    ctx.setState(s)

    const withAll = ctx.app.screen().join("\n")
    assert.match(withAll, /workspace_search/)
    assert.match(withAll, /Deep internal chain of thought/)
    assert.match(withAll, /Protocol looks clean\./)

    // Ctrl+T hides thinking, Ctrl+O hides tools
    ctx.app.press("ctrl+t")
    ctx.app.press("ctrl+o")
    const collapsed = ctx.app.screen().join("\n")
    assert.match(collapsed, /reasoning hidden/)
    assert.match(collapsed, /1 tool call hidden/)
  })

  it("renders interactive approval dialog and resolves on y / n / c", () => {
    const ctx = setupUiTest()
    ctx.setState(
      reduceState(ctx.getState(), {
        type: "approval_requested",
        approval: {
          id: "ap_1",
          sessionId: "sess-demo-01",
          toolName: "shell_exec",
          callId: "call_99",
          reason: "Run git status",
        },
      }),
    )

    const modalScreen = ctx.app.screen().join("\n")
    assert.match(modalScreen, /Tool Approval: shell_exec/)
    assert.match(modalScreen, /Run git status/)

    ctx.app.press("y")
    assert.deepEqual(ctx.resolvedApprovals, [{ id: "ap_1", outcome: "allowed-once" }])

    // Second approval rejected via 'n'
    ctx.setState(
      reduceState(ctx.getState(), {
        type: "approval_requested",
        approval: {
          id: "ap_2",
          sessionId: "sess-demo-01",
          toolName: "file_delete",
          reason: "Delete temp file",
        },
      }),
    )
    ctx.app.press("n")
    assert.deepEqual(ctx.resolvedApprovals[1], { id: "ap_2", outcome: "rejected" })
  })

  it("cycles mode with Alt+M and renders mode & model dialogs", () => {
    const ctx = setupUiTest()
    assert.match(ctx.app.screen().join("\n"), /\[workspace-write\]/)

    ctx.app.press("alt+m")
    assert.deepEqual(ctx.selectedModes, ["read-only"])
    assert.match(ctx.app.screen().join("\n"), /\[read-only\]/)

    ctx.setState(reduceState(ctx.getState(), { type: "set_mode_dialog", open: true }))
    assert.match(ctx.app.screen().join("\n"), /Switch Mode/)
    ctx.app.press("escape")
    assert.equal(ctx.getState().modeDialogOpen, false)

    ctx.setState(reduceState(ctx.getState(), { type: "set_model_dialog", open: true }))
    assert.match(ctx.app.screen().join("\n"), /Switch Model/)
    ctx.app.press("escape")
    assert.equal(ctx.getState().modelDialogOpen, false)
  })

  it("renders /login modal and masks API key input without leaking plaintext", () => {
    const ctx = setupUiTest()
    ctx.setState(
      reduceState(ctx.getState(), {
        type: "set_login_dialog",
        dialog: {
          open: true,
          step: "menu",
          accountSignedIn: false,
          apiKeyConfigured: false,
          apiKeySource: "none",
        },
      }),
    )
    const menuScreen = ctx.app.screen().join("\n")
    assert.match(menuScreen, /Login \/ Authentication/)
    assert.match(menuScreen, /DeepSeek Account/)
    assert.match(menuScreen, /DeepSeek API Key/)

    // Switch to masked API key step, type secret, verify masked output on screen
    ctx.setState(
      reduceState(ctx.getState(), {
        type: "set_login_dialog",
        dialog: {
          open: true,
          step: "api-key",
          accountSignedIn: false,
          apiKeyConfigured: false,
          apiKeySource: "none",
        },
      }),
    )
    ctx.app.type("sk-secret-42")
    const maskedScreen = ctx.app.screen().join("\n")
    assert.match(maskedScreen, /\*{12}/)
    assert.doesNotMatch(maskedScreen, /sk-secret-42/)

    ctx.app.press("enter")
    assert.deepEqual(ctx.submittedApiKeys, ["sk-secret-42"])
    assert.equal(ctx.getState().loginDialog.open, false)
  })

  it("shows slash-command autocomplete popup on '/', filters, completes on Tab, submits/fills on Enter, and dismisses on Esc", () => {
    const ctx = setupUiTest()

    // Typing '/' opens autocomplete popup with commands
    ctx.app.type("/")
    const allPopup = ctx.app.screen().join("\n")
    assert.match(allPopup, /Commands \(1\//)
    assert.match(allPopup, /\/login/)
    assert.match(allPopup, /\/mode/)

    // Typing 'mo' narrows to /mode and /model
    ctx.app.type("mo")
    const filteredPopup = ctx.app.screen().join("\n")
    assert.match(filteredPopup, /Commands \(2\)/)
    assert.match(filteredPopup, /\/mode/)
    assert.match(filteredPopup, /\/model/)

    // ArrowDown highlights /model, Tab fills '/model' into the input
    ctx.app.press("down")
    ctx.app.press("tab")
    assert.equal(ctx.getState().draft, "/model")
    assert.doesNotMatch(ctx.app.screen().join("\n"), /Commands \(/)

    // Clear draft, type '/he', press Enter -> submits '/help' immediately
    ctx.setState(reduceState(ctx.getState(), { type: "set_draft", value: "" }))
    ctx.app.type("/he")
    ctx.app.press("enter")
    assert.equal(ctx.submitted.at(-1), "/help")

    // Bare /permission, /plugin, /mcp submit immediately on Enter from autocomplete
    ctx.app.type("/perm")
    ctx.app.press("enter")
    assert.equal(ctx.submitted.at(-1), "/permission")

    ctx.app.type("/plug")
    ctx.app.press("enter")
    assert.equal(ctx.submitted.at(-1), "/plugin")

    ctx.app.type("/mc")
    ctx.app.press("enter")
    assert.equal(ctx.submitted.at(-1), "/mcp")

    // Type '/btw', press Enter -> fills '/btw ' (requires args) instead of submitting bare '/btw'
    const countBeforeBtw = ctx.submitted.length
    ctx.app.type("/btw")
    ctx.app.press("enter")
    assert.equal(ctx.submitted.length, countBeforeBtw)
    assert.equal(ctx.getState().draft, "/btw ")

    // Clear draft, type '/', press Escape -> dismisses popup for current draft
    ctx.setState(reduceState(ctx.getState(), { type: "set_draft", value: "" }))
    ctx.app.type("/")
    assert.match(ctx.app.screen().join("\n"), /Commands \(/)
    ctx.app.press("escape")
    assert.doesNotMatch(ctx.app.screen().join("\n"), /Commands \(/)
  })

  it("supports interactive type-to-filter, ArrowDown, Enter/Space toggle, and Esc clear-then-close in below-prompt drawer", () => {
    const ctx = setupUiTest()
    ctx.setState(
      reduceState(ctx.getState(), {
        type: "set_drawer",
        drawer: {
          kind: "plugins",
          title: "Installed Plugins",
          subtitle: "~/.dsh",
          items: [
            { value: "@acme/alpha", label: "@acme/alpha", detail: "enabled", status: "enabled" },
            { value: "@acme/git-tools", label: "@acme/git-tools", detail: "enabled", status: "enabled" },
            { value: "@acme/zebra", label: "@acme/zebra", detail: "disabled", status: "disabled" },
          ],
          filter: "",
          selectedIndex: 0,
          hint: "↑↓ move · enter/space toggle · type to filter · esc close",
        },
      }),
    )

    // Type 'git' to filter down to @acme/git-tools
    ctx.app.type("git")
    assert.equal(ctx.getState().drawer?.filter, "git")
    const filteredScreen = ctx.app.screen().join("\n")
    assert.match(filteredScreen, /Search: git/)
    assert.match(filteredScreen, /@acme\/git-tools/)
    assert.doesNotMatch(filteredScreen, /@acme\/zebra/)

    // Press Enter to toggle @acme/git-tools enabled -> disabled
    ctx.app.press("enter")
    assert.deepEqual(ctx.activatedDrawerItems, [{ kind: "plugins", value: "@acme/git-tools" }])
    const toggledItem = ctx.getState().drawer?.items.find((i) => i.value === "@acme/git-tools")
    assert.equal(toggledItem?.status, "disabled")

    // First Esc clears filter, second Esc closes drawer
    ctx.app.press("escape")
    assert.equal(ctx.getState().drawer?.filter, "")
    assert.ok(ctx.getState().drawer !== null)
    ctx.app.press("escape")
    assert.equal(ctx.getState().drawer, null)
  })

  it("navigates prompt history with ArrowUp and ArrowDown and restores unsent draft", () => {
    const ctx = setupUiTest()
    ctx.app.type("first prompt")
    ctx.app.press("enter")
    ctx.app.type("second prompt")
    ctx.app.press("enter")

    // Type partial unsent draft, then walk up/down history
    ctx.app.type("wip")
    ctx.app.press("up")
    assert.equal(ctx.getState().draft, "second prompt")
    ctx.app.press("up")
    assert.equal(ctx.getState().draft, "first prompt")
    ctx.app.press("down")
    assert.equal(ctx.getState().draft, "second prompt")
    ctx.app.press("down")
    assert.equal(ctx.getState().draft, "wip")
  })

  it("renders attachment chips bar above prompt and clears on submit", () => {
    const ctx = setupUiTest()
    ctx.setState(
      reduceState(ctx.getState(), {
        type: "add_attachments",
        attachments: [
          {
            id: "a1",
            kind: "image",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 42_000,
            dataBase64: "AAAA",
          },
          {
            id: "a2",
            kind: "file",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1_500_000,
            path: "/tmp/report.pdf",
          },
        ],
      }),
    )

    const withChips = ctx.app.screen().join("\n")
    assert.match(withChips, /screenshot\.png/)
    assert.match(withChips, /report\.pdf/)
    assert.match(withChips, /\/detach/)

    ctx.app.type("Inspect these")
    ctx.app.press("enter")
    assert.equal(ctx.getState().pendingAttachments.length, 0)
  })

  it("intercepts /detach locally even when attachments are queued (never forwards to dsh)", () => {
    let state = createInitialState({
      sessionId: "sess-detach",
      cwd: "/workspace",
      provider: "deepseek-account",
      model: "deepseek-flash",
      mock: true,
    })
    state = reduceState(state, {
      type: "connected",
      serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.3.0-rc.4-mock" },
    })
    state = reduceState(state, {
      type: "add_attachments",
      attachments: [
        {
          id: "a1",
          kind: "image",
          name: "one.png",
          mimeType: "image/png",
          sizeBytes: 100,
          dataBase64: "AA==",
        },
        {
          id: "a2",
          kind: "file",
          name: "two.pdf",
          mimeType: "application/pdf",
          sizeBytes: 200,
          path: "/tmp/two.pdf",
        },
      ],
    })

    const queriesSent: string[] = []
    const controller: TuiController = {
      getState: () => state,
      setDraft: (value) => {
        state = reduceState(state, { type: "set_draft", value })
      },
      submitInput: (value) => {
        state = reduceState(state, { type: "set_draft", value: "" })
        const cmd = parseLocalSlashCommand(value)
        if (cmd?.kind === "detach") {
          state =
            cmd.index !== undefined
              ? reduceState(state, { type: "remove_attachment", index: cmd.index })
              : reduceState(state, { type: "clear_attachments" })
          return
        }
        queriesSent.push(value)
      },
      resolveApproval: () => {},
      resolveQuestion: () => {},
      selectSession: () => {},
      closeSessionsDialog: () => {},
      selectMode: () => {},
      cycleMode: () => {},
      closeModeDialog: () => {},
      selectModel: () => {},
      closeModelDialog: () => {},
      startOAuthLogin: () => {},
      startApiKeyLogin: () => {},
      submitApiKey: () => {},
      useLoginProvider: () => {},
      signOutAccount: () => {},
      closeLoginDialog: () => {},
      closeDrawer: () => {},
      setDrawerFilter: () => {},
      moveDrawerSelection: () => {},
      activateDrawerItem: () => {},
      toggleThinking: () => {},
      toggleTools: () => {},
      quit: () => {},
    }

    const app = createTestApp({
      columns: 100,
      rows: 30,
      theme: dshTheme,
      view: createView(controller),
      keys: createKeyHandler(controller),
    })

    // /detach 1 removes only the first attachment and never calls query
    app.type("/detach 1")
    app.press("enter")
    assert.equal(queriesSent.length, 0)
    assert.equal(state.pendingAttachments.length, 1)
    assert.equal(state.pendingAttachments[0]?.name, "two.pdf")

    // Bare /detach removes remaining attachments and never calls query
    app.type("/detach")
    app.press("enter")
    assert.equal(queriesSent.length, 0)
    assert.equal(state.pendingAttachments.length, 0)
  })
})
