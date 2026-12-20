import { createInterface } from "node:readline"

let cwd = process.cwd()
let seq = 0
let pendingApprovalResolve = null

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params })
}

function sendEvent(sessionId, type, data) {
  notify("session.event", {
    sessionId,
    event: { type, seq: seq++, time: Date.now(), data },
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on("line", async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }

  // Response to server->client approval/request
  if (msg.id && !msg.method && pendingApprovalResolve) {
    const resolve = pendingApprovalResolve
    pendingApprovalResolve = null
    resolve(msg.result)
    return
  }

  if (!msg.id || !msg.method) return
  const { id, method, params = {} } = msg

  switch (method) {
    case "initialize": {
      if (typeof params.cwd === "string") cwd = params.cwd
      send({
        jsonrpc: "2.0",
        id,
        result: {
          serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.3.0-rc.4-test" },
        },
      })
      return
    }

    case "session/working-directory/get": {
      send({ jsonrpc: "2.0", id, result: { cwd } })
      return
    }

    case "session/working-directory/set": {
      cwd = params.path
      send({ jsonrpc: "2.0", id, result: { cwd } })
      return
    }

    case "session/resume": {
      send({ jsonrpc: "2.0", id, result: {} })
      return
    }

    case "session/query": {
      const sessionId = params.sessionId
      const text = (params.contentBlocks || [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")

      send({ jsonrpc: "2.0", id, result: { kind: "prompt", messageId: "msg_test_1" } })

      notify("session.status", { sessionId, status: "running" })
      sendEvent(sessionId, "turn/start", { turn: 1 })
      sendEvent(sessionId, "tool/call", {
        turn: 1,
        step: 1,
        callId: "call_1",
        name: "shell_exec",
        arguments: JSON.stringify({ cmd: "echo hi" }),
      })

      const approvalResult = await new Promise((resolve) => {
        pendingApprovalResolve = resolve
        send({
          jsonrpc: "2.0",
          id: "srv_appr_1",
          method: "approval/request",
          params: {
            sessionId,
            toolName: "shell_exec",
            callId: "call_1",
            reason: "Run echo hi",
          },
        })
      })

      const allowed = approvalResult && approvalResult.outcome === "allowed-once"
      sendEvent(sessionId, "tool/result", {
        turn: 1,
        step: 1,
        message: {
          id: "tool_res_1",
          role: "tool",
          toolCallId: "call_1",
          isError: !allowed,
          content: [{ type: "text", text: allowed ? "hi" : "denied" }],
          source: { kind: "tool", callId: "call_1" },
        },
      })

      sendEvent(sessionId, "assistant/message", {
        turn: 1,
        step: 1,
        message: {
          id: "asst_1",
          role: "assistant",
          content: [
            { type: "reasoning", text: "Checked command output." },
            { type: "text", text: `Echoed: ${text} (${allowed ? "approved" : "denied"})` },
          ],
          source: { kind: "model", provider: "deepseek-official", model: "deepseek-v4-flash" },
        },
        stream: [],
        usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
      })

      sendEvent(sessionId, "turn/end", { turn: 1, reason: { kind: "completed" } })
      notify("session.status", { sessionId, status: "idle" })
      return
    }

    case "shutdown": {
      send({ jsonrpc: "2.0", id, result: {} })
      process.exit(0)
      return
    }

    default: {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      })
    }
  }
})
