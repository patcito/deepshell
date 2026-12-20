import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  createInitialState,
  parseLocalSlashCommand,
  reduceState,
} from "../src/state/index.ts"

describe("state reducer", () => {
  it("handles full turn lifecycle, tool calls, reasoning, tokens, and user deduplication", () => {
    let state = createInitialState({
      sessionId: "sess-1",
      cwd: "/repo",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      mock: false,
    })

    state = reduceState(state, {
      type: "connected",
      serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.3.0-rc.4" },
    })
    assert.equal(state.connection, "ready")

    state = reduceState(state, {
      type: "user_submitted",
      id: "u1",
      text: "Check tests",
      time: 1000,
    })
    assert.equal(state.entries.length, 1)

    // Echoed user/message with identical text should not duplicate
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: {
            type: "user/message",
            seq: 1,
            time: 1001,
            data: {
              id: "u1-wire",
              role: "user",
              content: [{ type: "text", text: "Check tests" }],
              source: { kind: "sdk-user" },
            },
          },
        },
      },
    })
    assert.equal(state.entries.length, 1)

    // Turn start + tool call + tool result
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: { type: "turn/start", seq: 2, time: 1002, data: { turn: 1 } },
        },
      },
    })
    assert.equal(state.sessionStatus, "running")
    assert.equal(state.sessions[0]?.turnCount, 1)

    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: {
            type: "tool/call",
            seq: 3,
            time: 1003,
            data: { turn: 1, step: 1, callId: "c1", name: "shell_exec", arguments: '{"cmd":"npm test"}' },
          },
        },
      },
    })
    const runningTool = state.entries[1]
    assert.equal(runningTool?.kind, "tool")
    if (runningTool?.kind === "tool") {
      assert.equal(runningTool.call.status, "running")
    }

    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: {
            type: "tool/result",
            seq: 4,
            time: 1004,
            data: {
              turn: 1,
              step: 1,
              message: {
                id: "tr1",
                role: "tool",
                toolCallId: "c1",
                isError: false,
                content: [{ type: "text", text: "42 passed" }],
                source: { kind: "tool", callId: "c1" },
              },
            },
          },
        },
      },
    })
    const doneTool = state.entries[1]
    assert.equal(doneTool?.kind, "tool")
    if (doneTool?.kind === "tool") {
      assert.equal(doneTool.call.status, "done")
      assert.equal(doneTool.call.output, "42 passed")
    }

    // Assistant message with reasoning + text + token usage
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: {
            type: "assistant/message",
            seq: 5,
            time: 1005,
            data: {
              turn: 1,
              step: 1,
              message: {
                id: "a1",
                role: "assistant",
                content: [
                  { type: "reasoning", text: "All tests are green." },
                  { type: "text", text: "Everything passed!" },
                ],
                source: { kind: "model", model: "deepseek-v4-flash" },
              },
              stream: [],
              usage: { inputTokens: 200, outputTokens: 50, reasoningTokens: 20, totalTokens: 250 },
            },
          },
        },
      },
    })
    assert.equal(state.tokens.total, 250)
    assert.equal(state.tokens.reasoning, 20)
    const asst = state.entries[2]
    assert.equal(asst?.kind, "assistant")
    if (asst?.kind === "assistant") {
      assert.equal(asst.reasoning, "All tests are green.")
      assert.equal(asst.text, "Everything passed!")
    }

    // Turn end computes real duration and tok/s telemetry
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: { type: "turn/end", seq: 6, time: 3002, data: { turn: 1, reason: { kind: "completed" } } },
        },
      },
    })
    assert.equal(state.lastTurnDurationMs, 2000)
    assert.equal(state.lastTokPerSec, 25)

    // Collapse toggles & approval queue
    state = reduceState(state, { type: "toggle_thinking" })
    assert.equal(state.showThinking, false)
    state = reduceState(state, { type: "toggle_tools" })
    assert.equal(state.showTools, false)

    state = reduceState(state, {
      type: "approval_requested",
      approval: { id: "ap1", sessionId: "sess-1", toolName: "shell_exec", reason: "rm -rf" },
    })
    assert.equal(state.pendingApprovals.length, 1)
    state = reduceState(state, { type: "approval_resolved", id: "ap1", outcome: "rejected" })
    assert.equal(state.pendingApprovals.length, 0)

    // Subagent lifecycle
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "subagent.started",
        params: { parentSessionId: "sess-1", childSessionId: "child-1" },
      },
    })
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "subagent.finished",
        params: {
          provider: "local",
          agentId: "child-1",
          parentSessionId: "sess-1",
          childSessionId: "child-1",
          status: "ok",
          stopReason: "completed",
          lastAssistantMessage: [{ type: "text", text: "Subtask done" }],
        },
      },
    })
    const sub = state.entries.find((e) => e.kind === "subagent")
    assert.equal(sub?.kind, "subagent")
    if (sub?.kind === "subagent") {
      assert.equal(sub.status, "ok")
      assert.equal(sub.summary, "Subtask done")
    }
  })

  it("parses local slash commands and passes through native dsh commands", () => {
    assert.deepEqual(parseLocalSlashCommand("/help"), { kind: "help" })
    assert.deepEqual(parseLocalSlashCommand("/login"), { kind: "login" })
    assert.deepEqual(parseLocalSlashCommand("/login account"), { kind: "login", target: "account" })
    assert.deepEqual(parseLocalSlashCommand("/login api-key"), { kind: "login", target: "api-key" })
    assert.deepEqual(parseLocalSlashCommand("/new"), { kind: "new" })
    assert.deepEqual(parseLocalSlashCommand("/sessions"), { kind: "sessions" })
    assert.deepEqual(parseLocalSlashCommand("/sessions list"), { kind: "sessions", listOnly: true })
    assert.deepEqual(parseLocalSlashCommand("/mode"), { kind: "mode" })
    assert.deepEqual(parseLocalSlashCommand("/mode read-only"), { kind: "mode", target: "read-only" })
    assert.deepEqual(parseLocalSlashCommand("/permission"), { kind: "permission" })
    assert.deepEqual(parseLocalSlashCommand("/permission list"), { kind: "permission", target: "list" })
    assert.deepEqual(parseLocalSlashCommand("/permission read-only"), { kind: "permission", target: "read-only" })
    assert.deepEqual(parseLocalSlashCommand("/model"), { kind: "model" })
    assert.deepEqual(parseLocalSlashCommand("/model deepseek-account/deepseek-v4-pro"), {
      kind: "model",
      target: "deepseek-account/deepseek-v4-pro",
    })
    assert.deepEqual(parseLocalSlashCommand("/plugin"), { kind: "plugin" })
    assert.deepEqual(parseLocalSlashCommand("/plugin list"), { kind: "plugin", args: "list" })
    assert.deepEqual(parseLocalSlashCommand("/mcp"), { kind: "mcp" })
    assert.deepEqual(parseLocalSlashCommand("/mcp list"), { kind: "mcp", args: "list" })
    assert.deepEqual(parseLocalSlashCommand("/stop"), { kind: "stop" })
    assert.deepEqual(parseLocalSlashCommand("/toggle-thinking"), { kind: "toggle-thinking" })
    assert.deepEqual(parseLocalSlashCommand("/toggle-tools"), { kind: "toggle-tools" })
    assert.deepEqual(parseLocalSlashCommand("/cwd /tmp"), { kind: "cwd", path: "/tmp" })
    assert.deepEqual(parseLocalSlashCommand("/detach"), { kind: "detach" })
    assert.deepEqual(parseLocalSlashCommand("/detach 2"), { kind: "detach", index: 2 })
    assert.deepEqual(parseLocalSlashCommand("/clear"), { kind: "clear" })
    assert.deepEqual(parseLocalSlashCommand("/quit"), { kind: "quit" })
    // Native dsh commands & side questions return null so they go directly to session/query
    assert.equal(parseLocalSlashCommand("/btw what port is postgres on?"), null)
    assert.equal(parseLocalSlashCommand("/compact"), null)
    assert.equal(parseLocalSlashCommand("/plan"), null)
    assert.equal(parseLocalSlashCommand("/goal ship v1"), null)
    assert.equal(parseLocalSlashCommand("hello world"), null)
  })

  it("tracks plan/mode and permission/preset session events", () => {
    let state = createInitialState({
      sessionId: "sess-1",
      cwd: "/repo",
      provider: "deepseek-account",
      model: "deepseek-flash",
      mock: false,
    })

    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: { type: "plan/mode", seq: 1, time: 1000, data: { active: true } },
        },
      },
    })
    assert.equal(state.planMode, true)

    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: { type: "permission/preset", seq: 2, time: 1001, data: { preset: "read-only" } },
        },
      },
    })
    assert.equal(state.permissionMode, "read-only")
  })

  it("strips <system-reminder> blocks and hides pure reminder or synthetic user/message events", () => {
    let state = createInitialState({
      sessionId: "sess-1",
      cwd: "/repo",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      mock: false,
    })

    // Pure <system-reminder> message should be completely hidden
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: {
            type: "user/message",
            seq: 1,
            time: 1000,
            data: {
              id: "u-rem",
              role: "user",
              content: [
                {
                  type: "text",
                  text: "<system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-20T04:45:00Z\n</system-reminder>",
                },
              ],
              source: { kind: "user" },
            },
          },
        },
      },
    })
    assert.equal(state.entries.length, 0)

    // Mixed message: reminder stripped, real user text preserved
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: {
            type: "user/message",
            seq: 2,
            time: 1001,
            data: {
              id: "u-mixed",
              role: "user",
              content: [
                {
                  type: "text",
                  text: "<system-reminder>hidden metadata</system-reminder>\nExplain this diff",
                },
              ],
              source: { kind: "sdk-user" },
            },
          },
        },
      },
    })
    assert.equal(state.entries.length, 1)
    assert.equal(state.entries[0]?.kind, "user")
    if (state.entries[0]?.kind === "user") {
      assert.equal(state.entries[0].text, "Explain this diff")
    }

    // Synthetic injected user/message (non-user source) should be ignored
    state = reduceState(state, {
      type: "notification",
      notification: {
        method: "session.event",
        params: {
          sessionId: "sess-1",
          event: {
            type: "user/message",
            seq: 3,
            time: 1002,
            data: {
              id: "u-synth",
              role: "user",
              content: [{ type: "text", text: "Injected AGENTS.md context" }],
              source: { kind: "agents-md" },
            },
          },
        },
      },
    })
    assert.equal(state.entries.length, 1)
  })
})
