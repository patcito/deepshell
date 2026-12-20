import { chmod, lstat, mkdir, open, readFile, stat, unlink } from "node:fs/promises"
import { createConnection, createServer, type Server, type Socket } from "node:net"
import { dirname } from "node:path"
import type { HarnessClientLike } from "../client/index.ts"
import {
  JsonRpcLineTransport,
  type ApprovalRequestParams,
  type ApprovalRequestResult,
  type HarnessNotification,
  type InitializeParams,
  type InitializeResult,
  type SdkPromptContentBlock,
  type SdkUserQuestionRequest,
  type SdkUserQuestionResult,
} from "../protocol/index.ts"

const MAX_REPLAY_PER_SESSION = 200
const LOCK_STALE_MS = 10_000
const LOCK_TIMEOUT_MS = 5_000

export class DaemonAlreadyRunningError extends Error {
  constructor(socketPath: string) {
    super(`A live dsh-tui daemon is already listening at ${socketPath}`)
    this.name = "DaemonAlreadyRunningError"
  }
}

function probeSocketLive(socketPath: string, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection(socketPath)
    const timer = setTimeout(() => {
      socket.destroy()
      resolveProbe(false)
    }, timeoutMs)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.end()
      socket.destroy()
      resolveProbe(true)
    })
    socket.once("error", () => {
      clearTimeout(timer)
      socket.destroy()
      resolveProbe(false)
    })
  })
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

async function acquireStartupLock(lockPath: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600)
      try {
        await handle.writeFile(`${process.pid}\n`, "utf8")
      } finally {
        await handle.close()
      }
      return async () => {
        await unlink(lockPath).catch(() => {})
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err
      }
      // Check if existing lock is stale (dead PID or older than LOCK_STALE_MS)
      let stale = false
      try {
        const [raw, info] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)])
        const pid = Number.parseInt(raw.trim(), 10)
        const ageMs = Date.now() - info.mtimeMs
        if ((!Number.isNaN(pid) && !isPidAlive(pid)) || ageMs > LOCK_STALE_MS) {
          stale = true
        }
      } catch {
        // Lock disappeared between open and stat; retry immediately
        continue
      }
      if (stale) {
        await unlink(lockPath).catch(() => {})
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for daemon startup lock ${lockPath}`)
      }
      await new Promise((r) => setTimeout(r, 40))
    }
  }
}

export interface DshTuiDaemonServerOptions {
  socketPath: string
  client: HarnessClientLike
  /** Optional factory to recreate the underlying `dsh` subprocess when switching provider/model. */
  clientFactory?: () => HarnessClientLike
  onShutdown?: () => void
}

interface PendingApprovalEntry {
  params: ApprovalRequestParams
  resolve: (res: ApprovalRequestResult) => void
}

/**
 * Persistent background daemon owning one `dsh --profile sdk` runtime and
 * serving reattachable `dsh-tui` clients over an owner-only Unix domain socket.
 *
 * Client disconnect (`Ctrl+C` / `/quit`) detaches cleanly without killing `dsh`
 * or cancelling in-flight turns.
 */
export class DshTuiDaemonServer {
  private readonly socketPath: string
  private client: HarnessClientLike
  private readonly clientFactory: (() => HarnessClientLike) | undefined
  private readonly onShutdown: (() => void) | undefined
  private readonly startedAt = Date.now()
  private server: Server | undefined
  private readonly clients = new Set<JsonRpcLineTransport>()
  private readonly approvalClients = new Set<JsonRpcLineTransport>()
  private readonly questionClients = new Set<JsonRpcLineTransport>()
  private readonly replayBySession = new Map<string, HarnessNotification[]>()
  private readonly sessionStatuses = new Map<string, "idle" | "running">()
  private readonly pendingApprovals: PendingApprovalEntry[] = []
  private initPromise: Promise<InitializeResult> | undefined
  private initResult: InitializeResult | undefined
  private initParams: InitializeParams | undefined
  private unsubNotify: () => void = () => {}
  private boundSocket = false
  private closed = false

  constructor(options: DshTuiDaemonServerOptions) {
    this.socketPath = options.socketPath
    this.client = options.client
    this.clientFactory = options.clientFactory
    this.onShutdown = options.onShutdown
    this.bindBackendClient(this.client)
  }

  private bindBackendClient(client: HarnessClientLike): void {
    this.unsubNotify()
    this.client = client

    this.unsubNotify = client.onNotification((notification) => {
      this.recordAndBroadcast(notification)
    })

    client.onApprovalRequest(async (params) => {
      const target = this.pickApprovalClient()
      if (target) {
        try {
          const res = (await target.request("approval/request", params)) as ApprovalRequestResult
          return res
        } catch {
          // Client disconnected mid-approval; hold until another approval-capable client attaches
        }
      }
      return await new Promise<ApprovalRequestResult>((resolve) => {
        this.pendingApprovals.push({ params, resolve })
      })
    })

    client.onUserQuestion(async (params, { signal }) => {
      const target = this.pickQuestionClient()
      if (!target) return { cancelled: true }
      try {
        return (await target.request("user-question/ask", params, signal)) as SdkUserQuestionResult
      } catch {
        return { cancelled: true }
      }
    })
  }

  async start(): Promise<void> {
    const dir = dirname(this.socketPath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)

    const releaseLock = await acquireStartupLock(`${this.socketPath}.lock`)
    try {
      let existingStat: Awaited<ReturnType<typeof lstat>> | undefined
      try {
        existingStat = await lstat(this.socketPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err
        }
      }

      if (existingStat) {
        if (!existingStat.isSocket()) {
          throw new Error(`Refusing to overwrite non-socket file at ${this.socketPath}`)
        }
        if (await probeSocketLive(this.socketPath)) {
          throw new DaemonAlreadyRunningError(this.socketPath)
        }
        await unlink(this.socketPath)
      }

      const server = createServer((socket) => {
        this.handleConnection(socket)
      })
      this.server = server

      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen)
        server.listen(this.socketPath, () => {
          server.off("error", rejectListen)
          resolveListen()
        })
      })
      this.boundSocket = true
      await chmod(this.socketPath, 0o600)
    } finally {
      await releaseLock()
    }
  }

  async stop(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const entry of this.pendingApprovals.splice(0)) {
      entry.resolve({ outcome: "cancelled" })
    }
    for (const transport of this.clients) {
      transport.close()
    }
    this.clients.clear()
    this.approvalClients.clear()
    this.questionClients.clear()
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()))
      this.server = undefined
    }
    if (this.boundSocket) {
      this.boundSocket = false
      try {
        const st = await lstat(this.socketPath)
        if (st.isSocket()) {
          await unlink(this.socketPath)
        }
      } catch {
        // ignore
      }
    }
    await this.client.close()
    this.onShutdown?.()
  }

  private pickApprovalClient(): JsonRpcLineTransport | undefined {
    let last: JsonRpcLineTransport | undefined
    for (const c of this.approvalClients) last = c
    return last
  }

  private pickQuestionClient(): JsonRpcLineTransport | undefined {
    let last: JsonRpcLineTransport | undefined
    for (const c of this.questionClients) last = c
    return last
  }

  private flushPendingApprovals(transport: JsonRpcLineTransport): void {
    if (!this.approvalClients.has(transport) || this.pendingApprovals.length === 0) {
      return
    }
    const held = this.pendingApprovals.splice(0)
    for (const entry of held) {
      void transport
        .request("approval/request", entry.params)
        .then((res) => entry.resolve(res as ApprovalRequestResult))
        .catch(() => {
          this.pendingApprovals.push(entry)
        })
    }
  }

  private recordAndBroadcast(notification: HarnessNotification): void {
    const sid = this.extractSessionId(notification)
    if (sid) {
      let buf = this.replayBySession.get(sid)
      if (!buf) {
        buf = []
        this.replayBySession.set(sid, buf)
      }
      buf.push(notification)
      if (buf.length > MAX_REPLAY_PER_SESSION) {
        buf.shift()
      }
      if (notification.method === "session.status") {
        this.sessionStatuses.set(sid, notification.params.status)
      }
    }
    for (const transport of this.clients) {
      try {
        transport.notify(notification.method, notification.params)
      } catch {
        // ignore broken client socket
      }
    }
  }

  private extractSessionId(notification: HarnessNotification): string | undefined {
    switch (notification.method) {
      case "session.event":
      case "session.status":
      case "session.query.completed":
      case "user-question.cancelled":
        return notification.params.sessionId
      case "subagent.started":
      case "subagent.finished":
        return notification.params.parentSessionId
    }
  }

  private handleConnection(socket: Socket): void {
    const transport = new JsonRpcLineTransport(socket, socket)
    this.clients.add(transport)

    const cleanup = (): void => {
      this.clients.delete(transport)
      this.approvalClients.delete(transport)
      this.questionClients.delete(transport)
      transport.close()
    }
    socket.once("close", cleanup)
    socket.once("error", cleanup)

    transport.onRequest(async (method, params) => {
      switch (method) {
        case "initialize": {
          const reqParams = params as unknown as InitializeParams
          const hasRunningSession = [...this.sessionStatuses.values()].some((s) => s === "running")
          const routeChanged =
            this.initParams !== undefined &&
            (reqParams.provider !== this.initParams.provider ||
              reqParams.model !== this.initParams.model)
          if (this.initResult && routeChanged && !hasRunningSession && this.clientFactory) {
            await this.client.close()
            this.initResult = undefined
            this.initPromise = undefined
            this.initParams = undefined
            this.bindBackendClient(this.clientFactory())
          }
          let result: InitializeResult
          if (this.initResult) {
            result = this.initResult
          } else {
            this.initPromise ??= this.client
              .initialize(reqParams)
              .then((res) => {
                this.initResult = res
                this.initParams = reqParams
                return res
              })
              .catch((err) => {
                this.initPromise = undefined
                throw err
              })
            result = await this.initPromise
          }
          if (reqParams.approvalRequests === true) {
            this.approvalClients.add(transport)
            setImmediate(() => this.flushPendingApprovals(transport))
          }
          if (reqParams.capabilities?.userQuestions === true) {
            this.questionClients.add(transport)
          }
          return result
        }

        case "session/query": {
          const sessionId = String(params.sessionId ?? "")
          const contentBlocks = params.contentBlocks as SdkPromptContentBlock[]
          const timeZone = typeof params.timeZone === "string" ? params.timeZone : undefined
          return await this.client.query(
            sessionId,
            contentBlocks,
            timeZone ? { timeZone } : undefined,
          )
        }

        case "session/prompt": {
          const sessionId = String(params.sessionId ?? "")
          const contentBlocks = params.contentBlocks as SdkPromptContentBlock[]
          const timeZone = typeof params.timeZone === "string" ? params.timeZone : undefined
          const messageId = await this.client.prompt(
            sessionId,
            contentBlocks,
            timeZone ? { timeZone } : undefined,
          )
          return { messageId }
        }

        case "session/resume": {
          const sessionId = String(params.sessionId ?? "")
          const permissionMode =
            typeof params.permissionMode === "string" ? params.permissionMode : undefined
          // If the daemon already owns this live session, replay its buffered notifications instead of re-resuming
          if (this.replayBySession.has(sessionId) || this.sessionStatuses.has(sessionId)) {
            this.replayTo(transport, sessionId)
            return {}
          }
          await this.client.resumeSession(
            sessionId,
            permissionMode ? { permissionMode } : undefined,
          )
          return {}
        }

        case "daemon/replay": {
          const sessionId = String(params.sessionId ?? "")
          const count = this.replayTo(transport, sessionId)
          return { replayed: count, status: this.sessionStatuses.get(sessionId) ?? "idle" }
        }

        case "daemon/status": {
          return {
            pid: process.pid,
            uptimeMs: Date.now() - this.startedAt,
            initialized: this.initResult !== undefined,
            connectedClients: this.clients.size,
            activeSessions: [...this.sessionStatuses.entries()].map(([sessionId, status]) => ({
              sessionId,
              status,
            })),
          }
        }

        case "daemon/shutdown": {
          setImmediate(() => {
            void this.stop()
          })
          return {}
        }

        case "session/wait": {
          await this.client.waitSession(String(params.sessionId ?? ""))
          return {}
        }

        case "session/working-directory/get": {
          const cwd = await this.client.getWorkingDirectory(String(params.sessionId ?? ""))
          return { cwd }
        }

        case "session/working-directory/set": {
          const cwd = await this.client.setWorkingDirectory(
            String(params.sessionId ?? ""),
            String(params.path ?? ""),
          )
          return { cwd }
        }

        case "shutdown": {
          // Detaching client calls `shutdown`; keep daemon & dsh alive!
          return {}
        }

        default:
          throw new Error(`Unknown daemon method: ${method}`)
      }
    })

    transport.start()
  }

  private replayTo(transport: JsonRpcLineTransport, sessionId: string): number {
    const items = this.replayBySession.get(sessionId) ?? []
    for (const n of items) {
      try {
        transport.notify(n.method, n.params)
      } catch {
        break
      }
    }
    return items.length
  }
}
