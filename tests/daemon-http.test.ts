import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { detectRunningDsh, HttpHarnessClient } from "../src/client/index.ts"
import { JsonRpcResponseError, type HarnessNotification } from "../src/protocol/index.ts"

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer(handler)
    server.once("error", rejectStart)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo
      resolveStart({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      })
    })
  })
}

describe("detectRunningDsh", () => {
  it("detects a running dsh --profile web server (HTTP 200 HTML)", async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" })
      res.end("<html><body>DeepSeek Harness</body></html>")
    })
    try {
      const result = await detectRunningDsh({ url: srv.url, timeoutMs: 500 })
      assert.equal(result.detected, true)
      if (result.detected) {
        assert.equal(result.kind, "dsh-web")
        assert.equal(result.url, srv.url)
      }
    } finally {
      await srv.close()
    }
  })

  it("detects an HTTP JSON-RPC bridge via X-DSH-Protocol header", async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "x-dsh-protocol": "jsonrpc",
      })
      res.end(JSON.stringify({ protocol: "dsh-jsonrpc" }))
    })
    try {
      const result = await detectRunningDsh({ url: srv.url, timeoutMs: 500 })
      assert.equal(result.detected, true)
      if (result.detected) {
        assert.equal(result.kind, "http-jsonrpc")
      }
    } finally {
      await srv.close()
    }
  })

  it("returns detected: false when nothing is listening", async () => {
    const srv = await startServer((_req, res) => res.end())
    const closedUrl = srv.url
    await srv.close()

    const result = await detectRunningDsh({ url: closedUrl, timeoutMs: 250 })
    assert.deepEqual(result, { detected: false })
  })
})

describe("HttpHarnessClient", () => {
  it("completes initialize, session/query, cwd, resume, auth header, and error handling", async () => {
    let seenAuth: string | undefined
    let cwd = "/workspace"

    const srv = await startServer((req, res) => {
      seenAuth = req.headers.authorization
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id: string
          method: string
          params?: Record<string, unknown>
        }
        res.writeHead(200, { "content-type": "application/json" })
        switch (body.method) {
          case "initialize":
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { serverInfo: { name: "deepseek-harness-http-bridge", version: "0.1.0" } },
              }),
            )
            return
          case "session/working-directory/get":
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { cwd } }))
            return
          case "session/working-directory/set":
            cwd = String(body.params?.path ?? cwd)
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { cwd } }))
            return
          case "session/resume":
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }))
            return
          case "session/query":
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { kind: "prompt", messageId: "msg_http_1" },
                notifications: [
                  {
                    method: "session.status",
                    params: { sessionId: body.params?.sessionId, status: "idle" },
                  },
                ],
              }),
            )
            return
          default:
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                error: { code: -32601, message: `method not found: ${body.method}` },
              }),
            )
        }
      })
    })

    try {
      const client = new HttpHarnessClient({ url: `${srv.url}/rpc`, token: "secret-tok" })
      const notes: HarnessNotification[] = []
      client.onNotification((n) => notes.push(n))

      const init = await client.initialize({
        cwd: "/workspace",
        provider: "deepseek-official",
        model: "deepseek-v4-flash",
      })
      assert.equal(init.serverInfo.name, "deepseek-harness-http-bridge")
      assert.equal(seenAuth, "Bearer secret-tok")

      assert.equal(await client.getWorkingDirectory("s1"), "/workspace")
      assert.equal(await client.setWorkingDirectory("s1", "/tmp/next"), "/tmp/next")
      await client.resumeSession("s1")

      const qr = await client.query("s1", "hello over http")
      assert.deepEqual(qr, { kind: "prompt", messageId: "msg_http_1" })
      assert.equal(notes.length, 1)
      assert.equal(notes[0]?.method, "session.status")

      await assert.rejects(
        () => client.waitSession("s1"),
        (err: unknown) => err instanceof JsonRpcResponseError && err.code === -32601,
      )
      await client.close()
    } finally {
      await srv.close()
    }
  })
})
