import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { JsonRpcLineTransport, JsonRpcResponseError } from "../src/protocol/index.ts"

function createPair() {
  const aToB = new PassThrough()
  const bToA = new PassThrough()
  const client = new JsonRpcLineTransport(bToA, aToB)
  const server = new JsonRpcLineTransport(aToB, bToA)
  client.start()
  server.start()
  return { client, server, aToB, bToA }
}

describe("JsonRpcLineTransport", () => {
  it("handles partial chunks, multibyte UTF-8, multi-line chunks, and ignores malformed lines", async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const transport = new JsonRpcLineTransport(input, output)

    const received: Array<{ method: string; params: Record<string, unknown> }> = []
    transport.onNotification((method, params) => {
      received.push({ method, params })
    })
    transport.start()

    const line1 = JSON.stringify({ jsonrpc: "2.0", method: "session.status", params: { sessionId: "s1", status: "running" } })
    const line2 = JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: { text: "hello 🚀 世界" } })
    const combined = Buffer.from(`not-json-at-all\n\n${line1}\n${line2}\n`, "utf8")

    // Feed in tiny 7-byte slices to split multibyte chars and JSON frames.
    for (let i = 0; i < combined.length; i += 7) {
      input.write(combined.subarray(i, i + 7))
    }

    await new Promise((r) => setTimeout(r, 20))
    assert.equal(received.length, 2)
    assert.equal(received[0]?.method, "session.status")
    assert.equal(received[0]?.params.status, "running")
    assert.equal(received[1]?.method, "session.event")
    assert.equal(received[1]?.params.text, "hello 🚀 世界")

    transport.close()
  })

  it("correlates concurrent out-of-order request/response pairs", async () => {
    const { client, server } = createPair()

    server.onRequest(async (method, params) => {
      if (method === "slow") {
        await new Promise((r) => setTimeout(r, 30))
        return { which: "slow", v: params.v }
      }
      return { which: "fast", v: params.v }
    })

    const [slow, fast] = await Promise.all([
      client.request("slow", { v: 1 }),
      client.request("fast", { v: 2 }),
    ])

    assert.deepEqual(slow, { which: "slow", v: 1 })
    assert.deepEqual(fast, { which: "fast", v: 2 })

    client.close()
    server.close()
  })

  it("supports server->client interactive requests (approval/request)", async () => {
    const { client, server } = createPair()

    client.onRequest(async (method, params) => {
      assert.equal(method, "approval/request")
      assert.equal(params.toolName, "shell_exec")
      return { outcome: "allowed-once" }
    })

    const res = await server.request("approval/request", {
      sessionId: "sess-1",
      toolName: "shell_exec",
      callId: "call-42",
      reason: "Run tests",
    })

    assert.deepEqual(res, { outcome: "allowed-once" })
    client.close()
    server.close()
  })

  it("returns -32601 when no request handler is registered and -32603 on handler throw", async () => {
    const { client, server } = createPair()

    await assert.rejects(
      () => client.request("missing/method", {}),
      (err: unknown) => {
        assert.ok(err instanceof JsonRpcResponseError)
        assert.equal(err.code, -32601)
        return true
      },
    )

    server.onRequest(async () => {
      throw new Error("boom inside handler")
    })

    await assert.rejects(
      () => client.request("failing/method", {}),
      (err: unknown) => {
        assert.ok(err instanceof JsonRpcResponseError)
        assert.equal(err.code, -32603)
        assert.match(err.message, /boom inside handler/)
        return true
      },
    )

    client.close()
    server.close()
  })

  it("supports AbortSignal cancellation and fails pending requests on close", async () => {
    const { client, server } = createPair()

    server.onRequest(async () => {
      await new Promise((r) => setTimeout(r, 200))
      return { ok: true }
    })

    const controller = new AbortController()
    const aborted = client.request("hang", {}, controller.signal)
    controller.abort(new Error("cancelled by test"))
    await assert.rejects(() => aborted, /cancelled by test/)

    const pending = client.request("hang2", {})
    client.close()
    await assert.rejects(() => pending, /JSON-RPC transport closed/)
    await assert.rejects(() => client.request("after-close", {}), /JSON-RPC transport closed/)

    server.close()
  })
})
