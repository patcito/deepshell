import assert from "node:assert/strict"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import type {
  ApprovalRequestHandler,
  HarnessClientLike,
  NotificationListener,
  UserQuestionHandler,
} from "../src/client/index.ts"
import {
  DaemonAlreadyRunningError,
  DshTuiDaemonServer,
  ensureDaemonRunning,
  getRunningDaemonStatus,
  isDaemonReachable,
  SocketHarnessClient,
  stopRunningDaemon,
} from "../src/daemon/index.ts"
import { parseCliArgs, resolveClient } from "../src/index.ts"
import type {
  ApprovalRequestParams,
  ApprovalRequestResult,
  HarnessNotification,
  InitializeParams,
  InitializeResult,
  SdkPromptContentBlock,
  SessionQueryResult,
} from "../src/protocol/index.ts"

class ControlledFakeClient implements HarnessClientLike {
  readonly notifications = new Set<NotificationListener>()
  approvalHandler: ApprovalRequestHandler | undefined
  closed = false
  initCount = 0
  lastInit: InitializeParams | undefined
  pendingFinishTurn: (() => void) | undefined

  emit(notification: HarnessNotification): void {
    for (const l of this.notifications) l(notification)
  }

  requestApproval(params: ApprovalRequestParams): Promise<ApprovalRequestResult> {
    if (!this.approvalHandler) {
      return Promise.resolve({ outcome: "rejected" })
    }
    return this.approvalHandler(params)
  }

  onNotification(listener: NotificationListener): () => void {
    this.notifications.add(listener)
    return () => this.notifications.delete(listener)
  }
  onApprovalRequest(handler: ApprovalRequestHandler): void {
    this.approvalHandler = handler
  }
  onUserQuestion(_handler: UserQuestionHandler): void {}
  onStderr(_listener: (line: string) => void): () => void {
    return () => {}
  }
  onExit(_listener: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void): () => void {
    return () => {}
  }

  async initialize(params: InitializeParams): Promise<InitializeResult> {
    this.initCount += 1
    this.lastInit = params
    return { serverInfo: { name: "fake-dsh", version: "1.0.0" } }
  }

  async query(
    sessionId: string,
    _input: string | SdkPromptContentBlock[],
  ): Promise<SessionQueryResult> {
    this.emit({ method: "session.status", params: { sessionId, status: "running" } })
    this.emit({
      method: "session.event",
      params: {
        sessionId,
        event: { type: "turn/start", seq: 1, time: Date.now(), data: { turnId: "t1" } },
      },
    })
    // Allow test to finish turn asynchronously (e.g. after client 1 detaches)
    this.pendingFinishTurn = () => {
      this.emit({
        method: "session.event",
        params: {
          sessionId,
          event: {
            type: "assistant/message",
            seq: 2,
            time: Date.now(),
            data: { messageId: "m1", content: [{ type: "text", text: "Finished in background!" }] },
          },
        },
      })
      this.emit({
        method: "session.event",
        params: {
          sessionId,
          event: { type: "turn/end", seq: 3, time: Date.now(), data: { reason: { kind: "completed" } } },
        },
      })
      this.emit({ method: "session.status", params: { sessionId, status: "idle" } })
    }
    return { kind: "prompt", messageId: "msg_1" }
  }

  async prompt(): Promise<string> {
    return "msg_1"
  }
  async resumeSession(): Promise<void> {}
  async waitSession(): Promise<void> {}
  async getWorkingDirectory(): Promise<string> {
    return "/tmp"
  }
  async setWorkingDirectory(_sid: string, path: string): Promise<string> {
    return path
  }
  async close(): Promise<void> {
    this.closed = true
  }
}

describe("DshTuiDaemonServer + SocketHarnessClient", () => {
  it("detaches cleanly without stopping in-flight turns and replays events on reattach", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-tui-daemon-test-"))
    const socketPath = join(dir, "daemon.sock")
    const fake = new ControlledFakeClient()
    const daemon = new DshTuiDaemonServer({ socketPath, client: fake })
    await daemon.start()

    try {
      // Client 1 connects, initializes, starts a turn, then detaches mid-turn
      const c1 = new SocketHarnessClient(socketPath)
      const init1 = await c1.initialize({ cwd: "/tmp", provider: "deepseek-account", model: "deepseek-flash" })
      assert.equal(init1.serverInfo.name, "fake-dsh")
      await c1.query("sess-bg-1", "do long work")
      await c1.close()

      // Underlying dsh client MUST still be alive!
      assert.equal(fake.closed, false)
      assert.equal(await isDaemonReachable(socketPath), true)

      // Turn finishes while detached
      fake.pendingFinishTurn?.()

      // Client 2 attaches and resumes the session — receives replayed events!
      const c2 = new SocketHarnessClient(socketPath)
      const replayed: HarnessNotification[] = []
      c2.onNotification((n) => replayed.push(n))
      await c2.initialize({ cwd: "/tmp", provider: "deepseek-account", model: "deepseek-flash" })
      await c2.resumeSession("sess-bg-1")
      // Allow notification lines to flush
      await new Promise((r) => setTimeout(r, 30))

      assert.equal(fake.initCount, 1) // cached initialize reused
      const types = replayed
        .filter((n) => n.method === "session.event")
        .map((n) => (n.method === "session.event" ? n.params.event.type : ""))
      assert.ok(types.includes("turn/start"))
      assert.ok(types.includes("assistant/message"))
      assert.ok(types.includes("turn/end"))

      const status = await c2.getDaemonStatus()
      assert.equal(status.initialized, true)
      assert.equal(status.connectedClients, 1)
      await c2.close()
    } finally {
      await daemon.stop()
      assert.equal(fake.closed, true)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("ensureDaemonRunning spawns detached daemon, reuses it, and stopRunningDaemon stops it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-tui-launch-test-"))
    const socketPath = join(dir, "dsh-tui-daemon.sock")
    const fakeBin = join(dir, "fake-dsh")
    const fixturePath = join(process.cwd(), "tests", "fixtures", "fake-dsh.mjs")
    await writeFile(
      fakeBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fixturePath}" "$@"\n`,
      "utf8",
    )
    await chmod(fakeBin, 0o755)

    try {
      const first = await ensureDaemonRunning({
        socketPath,
        bin: fakeBin,
        cwd: dir,
        timeoutMs: 5_000,
      })
      assert.equal(first.started, true)
      assert.equal(await isDaemonReachable(socketPath), true)

      // Second call reuses the already-running daemon
      const second = await ensureDaemonRunning({
        socketPath,
        bin: fakeBin,
        cwd: dir,
        timeoutMs: 5_000,
      })
      assert.equal(second.started, false)

      // Connect and verify initialize round-trip through the detached daemon
      const client = new SocketHarnessClient(socketPath)
      const res = await client.initialize({ cwd: dir, provider: "deepseek-account", model: "deepseek-flash" })
      assert.equal(res.serverInfo.name, "deepseek-harness-sdk-runtime")
      await client.close()

      // Stop daemon cleanly
      const stopped = await stopRunningDaemon({ socketPath })
      assert.equal(stopped, true)
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(await isDaemonReachable(socketPath), false)
    } finally {
      await stopRunningDaemon({ socketPath }).catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("resolveClient attaches to daemon by default and falls back cleanly to stdio on error", async () => {
    const opts = parseCliArgs([], "/tmp", {})
    const okRes = await resolveClient(opts, {
      detectWeb: async () => ({ detected: false, url: "http://127.0.0.1:3080", hostPort: "127.0.0.1:3080" }),
      ensureDaemon: async () => ({ socketPath: "/tmp/nonexistent.sock", started: true }),
    })
    assert.equal(okRes.connectionMode, "daemon")
    assert.match(okRes.startupNotice ?? "", /detached background daemon/i)
    await okRes.client.close()

    const fallbackRes = await resolveClient(opts, {
      detectWeb: async () => ({ detected: false, url: "http://127.0.0.1:3080", hostPort: "127.0.0.1:3080" }),
      ensureDaemon: async () => {
        throw new Error("socket permission denied")
      },
    })
    assert.equal(fallbackRes.connectionMode, "sdk-stdio")
    assert.match(fallbackRes.startupNotice ?? "", /fell back to direct dsh --profile sdk/i)
    await fallbackRes.client.close()

    const noDetach = parseCliArgs(["--no-detach"], "/tmp", {})
    assert.equal(noDetach.spawn, true)
    assert.equal(parseCliArgs(["daemon", "status"], "/tmp", {}).daemonAction, "status")
    assert.equal(parseCliArgs(["daemon", "stop"], "/tmp", {}).daemonAction, "stop")
    assert.equal(parseCliArgs(["daemon"], "/tmp", {}).daemonAction, "status")
  })

  it("holds pending approval/request across status probes and delivers it only to an approval-capable TUI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-tui-appr-test-"))
    const socketPath = join(dir, "daemon.sock")
    const fake = new ControlledFakeClient()
    const daemon = new DshTuiDaemonServer({ socketPath, client: fake })
    await daemon.start()

    try {
      let resolved: ApprovalRequestResult | undefined
      const approvalPromise = fake
        .requestApproval({ sessionId: "s1", toolName: "bash", reason: "run tests" })
        .then((res) => {
          resolved = res
          return res
        })

      // One-shot reachability probe & daemon status query MUST NOT reject the held approval!
      assert.equal(await isDaemonReachable(socketPath), true)
      const status = await getRunningDaemonStatus({ socketPath })
      assert.ok(status !== null)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(resolved, undefined)

      // Now attach an interactive client with approvalRequests: true
      const tuiClient = new SocketHarnessClient(socketPath)
      const received: ApprovalRequestParams[] = []
      tuiClient.onApprovalRequest(async (params) => {
        received.push(params)
        return { outcome: "allowed-once" }
      })
      await tuiClient.initialize({
        cwd: dir,
        provider: "deepseek-account",
        model: "deepseek-flash",
        approvalRequests: true,
      })

      const finalResult = await approvalPromise
      assert.equal(finalResult.outcome, "allowed-once")
      assert.equal(received.length, 1)
      assert.equal(received[0]?.toolName, "bash")
      await tuiClient.close()
    } finally {
      await daemon.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("refuses to unlink or overwrite a live daemon socket or a non-socket file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-tui-race-test-"))
    const socketPath = join(dir, "daemon.sock")
    const regularFile = join(dir, "not-a-socket")
    await writeFile(regularFile, "keep-me", "utf8")

    const fake1 = new ControlledFakeClient()
    const daemon1 = new DshTuiDaemonServer({ socketPath, client: fake1 })
    await daemon1.start()

    try {
      // Second daemon targeting the same live socket MUST throw DaemonAlreadyRunningError
      const fake2 = new ControlledFakeClient()
      const daemon2 = new DshTuiDaemonServer({ socketPath, client: fake2 })
      await assert.rejects(() => daemon2.start(), DaemonAlreadyRunningError)
      await daemon2.stop()

      // First daemon MUST still be alive and reachable
      assert.equal(await isDaemonReachable(socketPath), true)
      assert.equal(fake1.closed, false)

      // Targeting a regular file MUST refuse and preserve the file
      const fake3 = new ControlledFakeClient()
      const daemon3 = new DshTuiDaemonServer({ socketPath: regularFile, client: fake3 })
      await assert.rejects(() => daemon3.start(), /non-socket file/i)
      await daemon3.stop()
      const { readFile } = await import("node:fs/promises")
      assert.equal(await readFile(regularFile, "utf8"), "keep-me")
    } finally {
      await daemon1.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
