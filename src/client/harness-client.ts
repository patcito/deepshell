import { spawn, type ChildProcess } from "node:child_process"
import { resolve } from "node:path"
import {
  JsonRpcLineTransport,
  JsonRpcResponseError,
  type ApprovalRequestResult,
  type CommandExecution,
  type HarnessNotification,
  type InitializeParams,
  type InitializeResult,
  type SdkPromptContentBlock,
  type SdkUserQuestionRequest,
  type SessionQueryResult,
} from "../protocol/index.ts"
import { resolveDshBinary } from "./resolve-bin.ts"
import type {
  ApprovalRequestHandler,
  HarnessClientLike,
  HarnessClientOptions,
  NotificationListener,
  UserQuestionHandler,
} from "./types.ts"

const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_500
const STDERR_TAIL_LIMIT = 200

export class TransportClosedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TransportClosedError"
  }
}

export class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RequestTimeoutError"
  }
}

export class SdkProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SdkProtocolError"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeInput(input: string | SdkPromptContentBlock[]): SdkPromptContentBlock[] {
  return typeof input === "string" ? [{ type: "text", text: input }] : input
}

function isUserQuestionRequest(value: unknown): value is SdkUserQuestionRequest {
  return (
    isRecord(value) &&
    typeof value.requestId === "string" &&
    value.requestId.length > 0 &&
    typeof value.sessionId === "string" &&
    Array.isArray(value.questions) &&
    value.questions.length > 0 &&
    value.questions.every(
      (q: unknown) => isRecord(q) && typeof q.id === "string" && typeof q.question === "string",
    )
  )
}

function parseCommandExecution(value: unknown): CommandExecution {
  if (
    isRecord(value) &&
    typeof value.commandId === "string" &&
    value.commandId.length > 0 &&
    isRecord(value.result)
  ) {
    const { kind, text, sourceEventSeq } = value.result
    if (
      kind === "success" &&
      (text === undefined || typeof text === "string") &&
      (sourceEventSeq === undefined ||
        (typeof sourceEventSeq === "number" && Number.isSafeInteger(sourceEventSeq) && sourceEventSeq >= 0))
    ) {
      return {
        commandId: value.commandId,
        result: {
          kind: "success",
          ...(text === undefined ? {} : { text }),
          ...(sourceEventSeq === undefined ? {} : { sourceEventSeq }),
        },
      }
    }
    if (kind === "error" && typeof text === "string" && text.trim().length > 0) {
      return {
        commandId: value.commandId,
        result: { kind: "error", text },
      }
    }
  }
  throw new SdkProtocolError(`session/query returned an invalid command result: ${JSON.stringify(value)}`)
}

export class SubprocessHarnessClient implements HarnessClientLike {
  private readonly options: HarnessClientOptions
  private child: ChildProcess | undefined
  private transport: JsonRpcLineTransport | undefined
  private readonly stderrTail: string[] = []
  private readonly notificationListeners = new Set<NotificationListener>()
  private readonly stderrListeners = new Set<(line: string) => void>()
  private readonly exitListeners = new Set<
    (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void
  >()
  private approvalHandler: ApprovalRequestHandler | undefined
  private userQuestionHandler: UserQuestionHandler | undefined
  private readonly pendingQuestions = new Map<string, AbortController>()
  private exitCode: number | null | undefined
  private spawnError: Error | undefined
  private closeTask: Promise<void> | undefined

  constructor(options: HarnessClientOptions = {}) {
    this.options = options
  }

  private resolveLaunch(): { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
    const cwd = resolve(this.options.cwd ?? process.cwd())
    const env: NodeJS.ProcessEnv = {
      ...(this.options.env ?? process.env),
      ...(this.options.dshHome === undefined ? {} : { DSH_HOME: resolve(cwd, this.options.dshHome) }),
    }
    if (this.options.command !== undefined) {
      return {
        command: this.options.command,
        args: this.options.args ?? [],
        cwd,
        env,
      }
    }
    const bin = resolveDshBinary({ explicitBin: this.options.bin, env })
    const profile = this.options.profile ?? "sdk"
    const patches = (this.options.patches ?? []).flatMap((p) => ["--patch", resolve(cwd, p)])
    return {
      command: bin,
      args: ["--profile", profile, ...patches],
      cwd,
      env,
    }
  }

  start(): void {
    if (this.closeTask !== undefined) {
      throw new TransportClosedError("DeepSeek Harness runtime client is closed")
    }
    if (this.child !== undefined) return

    const launch = this.resolveLaunch()
    const child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child = child

    child.once("error", (error) => {
      this.spawnError = error
      this.transport?.close()
      this.abortPendingQuestions(error)
      for (const listener of this.exitListeners) {
        listener({ code: null, signal: null, error })
      }
    })

    child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits concurrently with a write.
    })

    let stderrBuffer = ""
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      stderrBuffer += chunk
      const newline = stderrBuffer.lastIndexOf("\n")
      if (newline >= 0) {
        const lines = stderrBuffer.slice(0, newline).split("\n")
        stderrBuffer = stderrBuffer.slice(newline + 1)
        this.pushStderrLines(lines)
      }
    })
    child.stderr?.once("close", () => {
      if (stderrBuffer.length > 0) {
        this.pushStderrLines([stderrBuffer])
        stderrBuffer = ""
      }
    })

    child.once("exit", (code, signal) => {
      this.exitCode = code
      this.abortPendingQuestions(this.closedError("DeepSeek Harness runtime exited"))
      for (const listener of this.exitListeners) {
        listener({ code, signal })
      }
    })

    child.once("close", () => {
      this.transport?.close()
    })

    if (!child.stdout || !child.stdin) {
      throw new TransportClosedError("Failed to attach stdio pipes to dsh subprocess")
    }

    const transport = new JsonRpcLineTransport(child.stdout, child.stdin)
    transport.onRequest(async (method, params) => {
      if (method === "approval/request") {
        const handler = this.approvalHandler
        if (!handler) {
          return { outcome: "rejected" } satisfies ApprovalRequestResult
        }
        if (typeof params.sessionId !== "string" || typeof params.toolName !== "string") {
          throw new SdkProtocolError("approval/request requires sessionId and toolName")
        }
        return await handler({
          sessionId: params.sessionId,
          toolName: params.toolName,
          ...(typeof params.callId === "string" ? { callId: params.callId } : {}),
          ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
        })
      }

      if (method === "user-question/ask") {
        const handler = this.userQuestionHandler
        if (!handler) {
          return { cancelled: true }
        }
        if (!isUserQuestionRequest(params)) {
          throw new SdkProtocolError("user-question/ask requires requestId, sessionId, and questions")
        }
        const controller = new AbortController()
        this.pendingQuestions.set(params.requestId, controller)
        try {
          return await handler(params, { signal: controller.signal })
        } finally {
          this.pendingQuestions.delete(params.requestId)
        }
      }

      throw new SdkProtocolError(`unknown runtime request: ${method}`)
    })

    transport.onNotification((method, params) => {
      if (method === "user-question.cancelled" && typeof params.requestId === "string") {
        this.pendingQuestions
          .get(params.requestId)
          ?.abort(new Error("SDK runtime cancelled the user question"))
      }
      const notification = { method, params } as unknown as HarnessNotification
      for (const listener of this.notificationListeners) {
        listener(notification)
      }
    })

    transport.start()
    this.transport = transport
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

  onStderr(listener: (line: string) => void): () => void {
    this.stderrListeners.add(listener)
    return () => {
      this.stderrListeners.delete(listener)
    }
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
    this.start()
    const timeoutMs = this.options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS
    const wireParams: InitializeParams = {
      ...params,
      ...(this.approvalHandler !== undefined && params.approvalRequests === undefined
        ? { approvalRequests: true }
        : {}),
      ...(this.userQuestionHandler !== undefined
        ? { capabilities: { ...params.capabilities, userQuestions: true } }
        : {}),
    }
    const result = await this.rawRequest("initialize", wireParams, timeoutMs)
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
    const params = {
      sessionId,
      contentBlocks: normalizeInput(input),
      ...(options?.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    }
    const result = await this.rawRequest("session/query", params)
    if (isRecord(result)) {
      if (result.kind === "prompt" && typeof result.messageId === "string" && result.messageId.length > 0) {
        return { kind: "prompt", messageId: result.messageId }
      }
      if (result.kind === "command") {
        return { kind: "command", execution: parseCommandExecution(result.execution) }
      }
    }
    throw new SdkProtocolError(`session/query returned an invalid result: ${JSON.stringify(result)}`)
  }

  async prompt(
    sessionId: string,
    contentBlocks: SdkPromptContentBlock[],
    options?: { timeZone?: string },
  ): Promise<string> {
    const result = await this.rawRequest("session/prompt", {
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
    await this.rawRequest("session/resume", {
      sessionId,
      ...(options?.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
    })
  }

  async waitSession(sessionId: string): Promise<void> {
    await this.rawRequest("session/wait", { sessionId })
  }

  async getWorkingDirectory(sessionId: string): Promise<string> {
    const result = await this.rawRequest("session/working-directory/get", { sessionId })
    if (!isRecord(result) || typeof result.cwd !== "string") {
      throw new SdkProtocolError(`session/working-directory/get returned no cwd: ${JSON.stringify(result)}`)
    }
    return result.cwd
  }

  async setWorkingDirectory(sessionId: string, path: string): Promise<string> {
    const result = await this.rawRequest("session/working-directory/set", { sessionId, path })
    if (!isRecord(result) || typeof result.cwd !== "string") {
      throw new SdkProtocolError(`session/working-directory/set returned no cwd: ${JSON.stringify(result)}`)
    }
    return result.cwd
  }

  async close(): Promise<void> {
    this.closeTask ??= this.performClose()
    return this.closeTask
  }

  private async performClose(): Promise<void> {
    this.abortPendingQuestions(new TransportClosedError("SDK client is closing"))
    const child = this.child
    if (!child) return

    if (this.exitCode === undefined && this.spawnError === undefined) {
      try {
        await this.rawRequest(
          "shutdown",
          {},
          this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
        )
      } catch {
        // Best-effort protocol shutdown; dispose ladder below guarantees exit.
      }
    }

    await disposeChildProcess(child)
    this.transport?.close()
  }

  private async rawRequest(method: string, params: object, timeoutMs?: number): Promise<unknown> {
    this.start()
    if (this.exitCode !== undefined || this.spawnError !== undefined) {
      throw this.closedError("DeepSeek Harness runtime is not running")
    }
    const transport = this.transport
    if (!transport) {
      throw new TransportClosedError("DeepSeek Harness runtime is not running")
    }

    const effectiveTimeout = timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const stderr = this.stderrTail.length > 0 ? `\nstderr:\n${this.stderrTail.join("\n")}` : ""
      controller.abort(
        new RequestTimeoutError(`${method} timed out after ${effectiveTimeout}ms${stderr}`),
      )
    }, effectiveTimeout)
    try {
      return await transport.request(method, params, controller.signal)
    } catch (error) {
      if (error instanceof JsonRpcResponseError || error instanceof RequestTimeoutError) {
        throw error
      }
      throw this.closedError(error instanceof Error ? error.message : String(error))
    } finally {
      clearTimeout(timer)
    }
  }

  private pushStderrLines(lines: string[]): void {
    for (const line of lines) {
      if (line.length === 0) continue
      this.stderrTail.push(line)
      if (this.stderrTail.length > STDERR_TAIL_LIMIT) {
        this.stderrTail.shift()
      }
      for (const listener of this.stderrListeners) {
        listener(line)
      }
    }
  }

  private abortPendingQuestions(error: Error): void {
    for (const controller of this.pendingQuestions.values()) {
      controller.abort(error)
    }
    this.pendingQuestions.clear()
  }

  private closedError(reason: string): TransportClosedError {
    const parts = [reason]
    if (this.spawnError) parts.push(`spawn error: ${this.spawnError.message}`)
    if (this.exitCode !== undefined) parts.push(`exit code: ${String(this.exitCode)}`)
    if (this.stderrTail.length > 0) parts.push(`stderr tail:\n${this.stderrTail.join("\n")}`)
    return new TransportClosedError(parts.join("\n"))
  }
}

async function disposeChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return

  const waitExit = (ms: number): Promise<boolean> =>
    new Promise((resolveWait) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveWait(true)
        return
      }
      const onExit = (): void => {
        clearTimeout(timer)
        resolveWait(true)
      }
      const timer = setTimeout(() => {
        child.off("exit", onExit)
        resolveWait(false)
      }, ms)
      child.once("exit", onExit)
    })

  try {
    child.stdin?.end()
  } catch {
    // ignore
  }
  if (await waitExit(1_500)) return

  try {
    child.kill("SIGTERM")
  } catch {
    // ignore
  }
  if (await waitExit(1_500)) return

  try {
    child.kill("SIGKILL")
  } catch {
    // ignore
  }
  await waitExit(1_000)
}
