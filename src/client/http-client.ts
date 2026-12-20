import { randomUUID } from "node:crypto"
import {
  JsonRpcResponseError,
  type HarnessNotification,
  type InitializeParams,
  type InitializeResult,
  type SdkPromptContentBlock,
  type SessionQueryResult,
} from "../protocol/index.ts"
import { SdkProtocolError } from "./harness-client.ts"
import type {
  ApprovalRequestHandler,
  HarnessClientLike,
  NotificationListener,
  UserQuestionHandler,
} from "./types.ts"

export interface HttpHarnessClientOptions {
  /** Base HTTP(S) URL of a JSON-RPC 2.0 dsh bridge (e.g. `http://127.0.0.1:3080/rpc`). */
  url: string
  /** Optional Bearer token sent in `Authorization` header. */
  token?: string
  /** Per-request timeout in milliseconds (default 30_000). */
  timeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeInput(input: string | SdkPromptContentBlock[]): SdkPromptContentBlock[] {
  return typeof input === "string" ? [{ type: "text", text: input }] : input
}

/**
 * HTTP JSON-RPC 2.0 client implementing `HarnessClientLike` for attaching to an
 * already-running HTTP JSON-RPC `dsh` bridge (`--url <url>` / `DSH_URL`).
 */
export class HttpHarnessClient implements HarnessClientLike {
  private readonly url: string
  private readonly token: string | undefined
  private readonly timeoutMs: number
  private readonly notificationListeners = new Set<NotificationListener>()
  private readonly exitListeners = new Set<
    (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void
  >()

  constructor(options: HttpHarnessClientOptions) {
    this.url = options.url
    this.token = options.token
    this.timeoutMs = options.timeoutMs ?? 30_000
  }

  onNotification(listener: NotificationListener): () => void {
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  onApprovalRequest(_handler: ApprovalRequestHandler): void {
    // Unary HTTP transport does not receive server->client requests.
  }

  onUserQuestion(_handler: UserQuestionHandler): void {
    // Unary HTTP transport does not receive server->client requests.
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
    const result = await this.rpc("initialize", params)
    if (
      !isRecord(result) ||
      !isRecord(result.serverInfo) ||
      typeof result.serverInfo.name !== "string" ||
      typeof result.serverInfo.version !== "string"
    ) {
      throw new SdkProtocolError(`initialize returned invalid serverInfo: ${JSON.stringify(result)}`)
    }
    return {
      serverInfo: {
        name: result.serverInfo.name,
        version: result.serverInfo.version,
      },
    }
  }

  async query(
    sessionId: string,
    input: string | SdkPromptContentBlock[],
    options?: { timeZone?: string },
  ): Promise<SessionQueryResult> {
    const result = await this.rpc("session/query", {
      sessionId,
      contentBlocks: normalizeInput(input),
      ...(options?.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    })
    if (isRecord(result)) {
      if (result.kind === "prompt" && typeof result.messageId === "string") {
        return { kind: "prompt", messageId: result.messageId }
      }
      if (result.kind === "command" && isRecord(result.execution)) {
        return result as unknown as SessionQueryResult
      }
    }
    throw new SdkProtocolError(`session/query returned invalid result: ${JSON.stringify(result)}`)
  }

  async prompt(
    sessionId: string,
    contentBlocks: SdkPromptContentBlock[],
    options?: { timeZone?: string },
  ): Promise<string> {
    const result = await this.rpc("session/prompt", {
      sessionId,
      contentBlocks,
      ...(options?.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    })
    if (!isRecord(result) || typeof result.messageId !== "string") {
      throw new SdkProtocolError(`session/prompt returned no messageId: ${JSON.stringify(result)}`)
    }
    return result.messageId
  }

  async resumeSession(sessionId: string, options?: { permissionMode?: string }): Promise<void> {
    await this.rpc("session/resume", {
      sessionId,
      ...(options?.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
    })
  }

  async waitSession(sessionId: string): Promise<void> {
    await this.rpc("session/wait", { sessionId })
  }

  async getWorkingDirectory(sessionId: string): Promise<string> {
    const result = await this.rpc("session/working-directory/get", { sessionId })
    if (!isRecord(result) || typeof result.cwd !== "string") {
      throw new SdkProtocolError(`session/working-directory/get returned no cwd`)
    }
    return result.cwd
  }

  async setWorkingDirectory(sessionId: string, path: string): Promise<string> {
    const result = await this.rpc("session/working-directory/set", { sessionId, path })
    if (!isRecord(result) || typeof result.cwd !== "string") {
      throw new SdkProtocolError(`session/working-directory/set returned no cwd`)
    }
    return result.cwd
  }

  async close(): Promise<void> {
    // Do not shut down a shared daemon when detaching.
  }

  private async rpc(method: string, params: object): Promise<unknown> {
    const id = `req_${randomUUID().replaceAll("-", "")}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
      }
      if (this.token) {
        headers.authorization = `Bearer ${this.token}`
      }
      const res = await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} from ${this.url}`)
      }
      const frame = (await res.json()) as Record<string, unknown>
      if (Array.isArray(frame.notifications)) {
        for (const n of frame.notifications) {
          if (isRecord(n) && typeof n.method === "string") {
            const notification = n as unknown as HarnessNotification
            for (const listener of this.notificationListeners) {
              listener(notification)
            }
          }
        }
      }
      if (isRecord(frame.error)) {
        throw new JsonRpcResponseError(
          typeof frame.error.code === "number" ? frame.error.code : undefined,
          typeof frame.error.message === "string" ? frame.error.message : "JSON-RPC error",
          frame.error.data,
        )
      }
      return frame.result
    } finally {
      clearTimeout(timer)
    }
  }
}
