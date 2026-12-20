import { createConnection, type Socket } from "node:net"
import type {
  ApprovalRequestHandler,
  HarnessClientLike,
  NotificationListener,
  UserQuestionHandler,
} from "../client/types.ts"
import {
  JsonRpcLineTransport,
  type ApprovalRequestResult,
  type HarnessNotification,
  type InitializeParams,
  type InitializeResult,
  type SdkPromptContentBlock,
  type SdkUserQuestionRequest,
  type SessionQueryResult,
} from "../protocol/index.ts"
import { SdkProtocolError, TransportClosedError } from "../client/harness-client.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeInput(input: string | SdkPromptContentBlock[]): SdkPromptContentBlock[] {
  return typeof input === "string" ? [{ type: "text", text: input }] : input
}

/**
 * `HarnessClientLike` implementation over a local Unix domain socket connecting
 * to the detached `dsh-tui` daemon. Calling `close()` detaches cleanly without
 * killing the daemon or cancelling in-flight turns.
 */
export class SocketHarnessClient implements HarnessClientLike {
  private readonly socketPath: string
  private socket: Socket | undefined
  private transport: JsonRpcLineTransport | undefined
  private connectTask: Promise<void> | undefined
  private readonly notificationListeners = new Set<NotificationListener>()
  private readonly exitListeners = new Set<
    (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void
  >()
  private approvalHandler: ApprovalRequestHandler | undefined
  private userQuestionHandler: UserQuestionHandler | undefined
  private closed = false

  constructor(socketPath: string) {
    this.socketPath = socketPath
  }

  private async ensureConnected(): Promise<JsonRpcLineTransport> {
    if (this.closed) {
      throw new TransportClosedError("SocketHarnessClient is closed")
    }
    if (this.transport) return this.transport

    this.connectTask ??= new Promise<void>((resolveConnect, rejectConnect) => {
      const socket = createConnection(this.socketPath)
      const onError = (err: Error): void => {
        this.connectTask = undefined
        rejectConnect(err)
      }
      socket.once("error", onError)
      socket.once("connect", () => {
        socket.off("error", onError)
        this.socket = socket
        const transport = new JsonRpcLineTransport(socket, socket)

        transport.onNotification((method, params) => {
          const notification = { method, params } as unknown as HarnessNotification
          for (const listener of this.notificationListeners) {
            listener(notification)
          }
        })

        transport.onRequest(async (method, params) => {
          if (method === "approval/request") {
            if (!this.approvalHandler) {
              return { outcome: "rejected" } satisfies ApprovalRequestResult
            }
            return await this.approvalHandler({
              sessionId: String(params.sessionId ?? ""),
              toolName: String(params.toolName ?? ""),
              ...(typeof params.callId === "string" ? { callId: params.callId } : {}),
              ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
            })
          }
          if (method === "user-question/ask") {
            if (!this.userQuestionHandler) return { cancelled: true }
            const ac = new AbortController()
            return await this.userQuestionHandler(params as unknown as SdkUserQuestionRequest, {
              signal: ac.signal,
            })
          }
          throw new SdkProtocolError(`Unknown daemon request: ${method}`)
        })

        socket.once("close", () => {
          if (!this.closed) {
            for (const listener of this.exitListeners) {
              listener({ code: 0, signal: null })
            }
          }
        })

        transport.start()
        this.transport = transport
        resolveConnect()
      })
    })

    await this.connectTask
    if (!this.transport) {
      throw new TransportClosedError("Failed to connect to dsh-tui daemon")
    }
    return this.transport
  }

  onNotification(listener: NotificationListener): () => void {
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  onApprovalRequest(handler: ApprovalRequestHandler): void {
    this.approvalHandler = handler
  }

  onUserQuestion(handler: UserQuestionHandler): void {
    this.userQuestionHandler = handler
  }

  onStderr(_listener: (line: string) => void): () => void {
    return () => {}
  }

  onExit(
    listener: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void,
  ): () => void {
    this.exitListeners.add(listener)
    return () => {
      this.exitListeners.delete(listener)
    }
  }

  async initialize(params: InitializeParams): Promise<InitializeResult> {
    const t = await this.ensureConnected()
    const res = await t.request("initialize", params)
    if (!isRecord(res) || !isRecord(res.serverInfo)) {
      throw new SdkProtocolError(`initialize returned invalid serverInfo`)
    }
    return {
      serverInfo: {
        name: String(res.serverInfo.name),
        version: String(res.serverInfo.version),
      },
    }
  }

  async query(
    sessionId: string,
    input: string | SdkPromptContentBlock[],
    options?: { timeZone?: string },
  ): Promise<SessionQueryResult> {
    const t = await this.ensureConnected()
    const res = await t.request("session/query", {
      sessionId,
      contentBlocks: normalizeInput(input),
      ...(options?.timeZone ? { timeZone: options.timeZone } : {}),
    })
    return res as SessionQueryResult
  }

  async prompt(
    sessionId: string,
    contentBlocks: SdkPromptContentBlock[],
    options?: { timeZone?: string },
  ): Promise<string> {
    const t = await this.ensureConnected()
    const res = (await t.request("session/prompt", {
      sessionId,
      contentBlocks,
      ...(options?.timeZone ? { timeZone: options.timeZone } : {}),
    })) as { messageId: string }
    return res.messageId
  }

  async resumeSession(sessionId: string, options?: { permissionMode?: string }): Promise<void> {
    const t = await this.ensureConnected()
    await t.request("session/resume", {
      sessionId,
      ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
    })
  }

  async waitSession(sessionId: string): Promise<void> {
    const t = await this.ensureConnected()
    await t.request("session/wait", { sessionId })
  }

  async getWorkingDirectory(sessionId: string): Promise<string> {
    const t = await this.ensureConnected()
    const res = (await t.request("session/working-directory/get", { sessionId })) as { cwd: string }
    return res.cwd
  }

  async setWorkingDirectory(sessionId: string, path: string): Promise<string> {
    const t = await this.ensureConnected()
    const res = (await t.request("session/working-directory/set", { sessionId, path })) as {
      cwd: string
    }
    return res.cwd
  }

  async replaySession(sessionId: string): Promise<{ replayed: number; status: string }> {
    const t = await this.ensureConnected()
    return (await t.request("daemon/replay", { sessionId })) as {
      replayed: number
      status: string
    }
  }

  async getDaemonStatus(): Promise<Record<string, unknown>> {
    const t = await this.ensureConnected()
    return (await t.request("daemon/status", {})) as Record<string, unknown>
  }

  async shutdownDaemon(): Promise<void> {
    const t = await this.ensureConnected()
    await t.request("daemon/shutdown", {})
  }

  /** Detach cleanly from the daemon without stopping it or any running turns. */
  async close(): Promise<void> {
    this.closed = true
    this.transport?.close()
    this.transport = undefined
    if (this.socket && !this.socket.destroyed) {
      this.socket.end()
      this.socket.destroy()
    }
    this.socket = undefined
  }
}
