import { chmod, mkdir, unlink } from "node:fs/promises"
import { createServer, type Server, type Socket } from "node:net"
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
  private readonly replayBySession = new Map<string, HarnessNotification[]>()
  private readonly sessionStatuses = new Map<string, "idle" | "running">()
  private readonly pendingApprovals: PendingApprovalEntry[] = []
  private initPromise: Promise<InitializeResult> | undefined
  private initResult: InitializeResult | undefined
  private initParams: InitializeParams | undefined
  private unsubNotify: () => void = () => {}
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
      const target = this.pickActiveClient()
      if (target) {
        try {
          const res = (await target.request("approval/request", params)) as ApprovalRequestResult
          return res
        } catch {
          // Client disconnected mid-approval; hold until another client attaches
        }
      }
      return await new Promise<ApprovalRequestResult>((resolve) => {
        this.pendingApprovals.push({ params, resolve })
      })
    })

    client.onUserQuestion(async (params, { signal }) => {
      const target = this.pickActiveClient()
      if (!target) return { cancelled: true }
      try {
        return (await target.request("user-question/ask", params, signal)) as SdkUserQuestionResult
      } catch {
        return { cancelled: true }
      }
    })
  }

  async start(): Promise<void> {
    await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 })
    try {
      await unlink(this.socketPath)
    } catch {
      // ignore if socket does not exist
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
    await chmod(this.socketPath, 0o600)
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
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()))
      this.server = undefined
    }
    try {
      await unlink(this.socketPath)
    } catch {
      // ignore
    }
    await this.client.close()
    this.onShutdown?.()
  }

  private pickActiveClient(): JsonRpcLineTransport | undefined {
    let last: JsonRpcLineTransport | undefined
    for (const c of this.clients) last = c
    return last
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
      transport.close()
    }
    socket.once("close", cleanup)
    socket.once("error", cleanup)

    // Deliver any held approval requests to the newly attached client
    if (this.pendingApprovals.length > 0) {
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
          if (this.initResult) return this.initResult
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
          return await this.initPromise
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
