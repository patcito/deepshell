import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { SubprocessHarnessClient } from "../src/client/index.ts"
import type { HarnessNotification } from "../src/protocol/index.ts"
import { parseCliArgs } from "../src/index.ts"

const fixturePath = resolve(fileURLToPath(new URL("./fixtures/fake-dsh.mjs", import.meta.url)))

describe("SubprocessHarnessClient", () => {
  it("completes initialize, session/query, approval/request, session.event, cwd, resume, and shutdown over stdio", async () => {
    const client = new SubprocessHarnessClient({
      command: process.execPath,
      args: [fixturePath],
      cwd: process.cwd(),
    })

    const notifications: HarnessNotification[] = []
    client.onNotification((n) => notifications.push(n))

    const approvalCalls: string[] = []
    client.onApprovalRequest(async (params) => {
      approvalCalls.push(`${params.toolName}:${params.callId ?? ""}`)
      return { outcome: "allowed-once" }
    })

    const init = await client.initialize({
      cwd: process.cwd(),
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      approvalRequests: true,
    })
    assert.equal(init.serverInfo.name, "deepseek-harness-sdk-runtime")

    const initialCwd = await client.getWorkingDirectory("sess-1")
    assert.equal(initialCwd, process.cwd())

    const nextCwd = await client.setWorkingDirectory("sess-1", "/tmp")
    assert.equal(nextCwd, "/tmp")

    await client.resumeSession("sess-1")

    const queryResult = await client.query("sess-1", "hello harness")
    assert.deepEqual(queryResult, { kind: "prompt", messageId: "msg_test_1" })

    // Wait for idle notification
    await new Promise<void>((resolveWait, rejectWait) => {
      const deadline = setTimeout(() => rejectWait(new Error("timed out waiting for idle")), 3_000)
      const check = () => {
        if (
          notifications.some(
            (n) => n.method === "session.status" && n.params.status === "idle",
          )
        ) {
          clearTimeout(deadline)
          resolveWait()
          return
        }
        setTimeout(check, 15)
      }
      check()
    })

    assert.deepEqual(approvalCalls, ["shell_exec:call_1"])
    const eventTypes = notifications
      .filter((n): n is Extract<HarnessNotification, { method: "session.event" }> => n.method === "session.event")
      .map((n) => n.params.event.type)
    assert.deepEqual(eventTypes, [
      "turn/start",
      "tool/call",
      "tool/result",
      "assistant/message",
      "turn/end",
    ])

    await client.close()
  })
})

describe("parseCliArgs", () => {
  it("parses defaults (deepseek-account without API key, deepseek-official with DEEPSEEK_API_KEY) and flags accurately", () => {
    const defaultsNoKey = parseCliArgs([], "/work", {})
    assert.equal(defaultsNoKey.bin, "dsh")
    assert.equal(defaultsNoKey.profile, "sdk")
    assert.equal(defaultsNoKey.cwd, "/work")
    assert.equal(defaultsNoKey.provider, "deepseek-account")
    assert.equal(defaultsNoKey.model, "deepseek-flash")
    assert.equal(defaultsNoKey.mock, false)

    const defaultsWithKey = parseCliArgs([], "/work", { DEEPSEEK_API_KEY: "sk-test" })
    assert.equal(defaultsWithKey.provider, "deepseek-official")
    assert.equal(defaultsWithKey.model, "deepseek-flash")

    const custom = parseCliArgs(
      [
        "--mock",
        "--bin",
        "/usr/local/bin/dsh",
        "--profile",
        "custom",
        "--cwd",
        "sub",
        "--provider",
        "deepseek-official",
        "--model",
        "deepseek-reasoner",
        "--session",
        "s-42",
        "--resume",
      ],
      "/work",
      {},
    )
    assert.equal(custom.mock, true)
    assert.equal(custom.bin, "/usr/local/bin/dsh")
    assert.equal(custom.profile, "custom")
    assert.equal(custom.cwd, "/work/sub")
    assert.equal(custom.model, "deepseek-reasoner")
    assert.equal(custom.session, "s-42")
    assert.equal(custom.resume, true)
  })

  it("treats --resume without --session as resume-latest and rejects unknown options", () => {
    const resumeLatest = parseCliArgs(["--resume"], "/work", {})
    assert.equal(resumeLatest.resume, true)
    assert.equal(resumeLatest.continueLatest, true)
    assert.throws(() => parseCliArgs(["--wat"], "/work", {}), /Unknown option/)
  })
})
