import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import type {
  HarnessNotification,
  InitializeParams,
  InitializeResult,
  SdkPromptContentBlock,
  SessionEvent,
  SessionQueryResult,
} from "../protocol/index.ts"
import type {
  ApprovalRequestHandler,
  HarnessClientLike,
  NotificationListener,
  UserQuestionHandler,
} from "./types.ts"

/**
 * In-process mock DeepSeek Harness SDK client for `--mock` demo mode and tests.
 * Emits authentic `dsh` JSON-RPC protocol notifications (`session.status`,
 * `session.event`, `approval/request`) without requiring `dsh` to be installed.
 */
export class MockHarnessClient implements HarnessClientLike {
  private readonly notificationListeners = new Set<NotificationListener>()
  private approvalHandler: ApprovalRequestHandler | undefined
  private userQuestionHandler: UserQuestionHandler | undefined
  private cwd = process.cwd()
  private model = "deepseek-v4-flash"
  private provider = "deepseek-official"
  private seq = 0
  private turn = 0
  private closed = false
  private readonly stepDelayMs: number

  constructor(options: { stepDelayMs?: number } = {}) {
    this.stepDelayMs = options.stepDelayMs ?? 320
  }

  async initialize(params: InitializeParams): Promise<InitializeResult> {
    this.cwd = resolve(params.cwd)
    this.provider = params.provider
    this.model = params.model
    return {
      serverInfo: {
        name: "deepseek-harness-sdk-runtime",
        version: "0.3.0-rc.4-mock",
      },
    }
  }

  async query(
    sessionId: string,
    input: string | SdkPromptContentBlock[],
  ): Promise<SessionQueryResult> {
    const text =
      typeof input === "string"
        ? input
        : input
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text)
            .join("\n")
    const messageId = `msg_${randomUUID().slice(0, 8)}`
    void this.runMockTurn(sessionId, messageId, text)
    return { kind: "prompt", messageId }
  }

  async prompt(sessionId: string, contentBlocks: SdkPromptContentBlock[]): Promise<string> {
    const res = await this.query(sessionId, contentBlocks)
    return res.kind === "prompt" ? res.messageId : `msg_${randomUUID().slice(0, 8)}`
  }

  async resumeSession(_sessionId: string): Promise<void> {
    // No-op in mock mode.
  }

  async waitSession(_sessionId: string): Promise<void> {
    // No-op in mock mode.
  }

  async getWorkingDirectory(_sessionId: string): Promise<string> {
    return this.cwd
  }

  async setWorkingDirectory(_sessionId: string, path: string): Promise<string> {
    this.cwd = resolve(this.cwd, path)
    return this.cwd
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
    _listener: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void,
  ): () => void {
    return () => {}
  }

  async close(): Promise<void> {
    this.closed = true
  }

  private emit(notification: HarnessNotification): void {
    if (this.closed) return
    for (const listener of this.notificationListeners) {
      listener(notification)
    }
  }

  private emitEvent(sessionId: string, event: Omit<SessionEvent, "seq" | "time">): void {
    this.emit({
      method: "session.event",
      params: {
        sessionId,
        event: {
          ...event,
          seq: this.seq++,
          time: Date.now(),
        } as SessionEvent,
      },
    })
  }

  private async delay(ms: number): Promise<void> {
    if (ms <= 0 || this.closed) return
    await new Promise<void>((r) => setTimeout(r, ms))
  }

  private async runMockTurn(sessionId: string, messageId: string, promptText: string): Promise<void> {
    const turn = ++this.turn
    this.emit({ method: "session.status", params: { sessionId, status: "running" } })
    this.emitEvent(sessionId, { type: "turn/start", data: { turn } })
    this.emitEvent(sessionId, {
      type: "user/message",
      data: {
        id: messageId,
        role: "user",
        content: [{ type: "text", text: promptText }],
        source: { kind: "sdk-user" },
      },
    })
    this.emitEvent(sessionId, { type: "step/start", data: { turn, step: 1 } })

    await this.delay(this.stepDelayMs)
    if (this.closed) return

    const wantsApproval = /\b(run|exec|shell|bash|delete|write|approve|test)\b/i.test(promptText)
    const callId = `call_${randomUUID().slice(0, 8)}`
    const toolName = wantsApproval ? "shell_exec" : "workspace_search"
    const toolArgs = wantsApproval
      ? JSON.stringify({ command: "git status --short", cwd: this.cwd })
      : JSON.stringify({ query: promptText.slice(0, 48), path: this.cwd })

    this.emitEvent(sessionId, {
      type: "tool/call",
      data: { turn, step: 1, callId, name: toolName, arguments: toolArgs },
    })

    let toolOutput = wantsApproval
      ? "M src/ui/view.ts\n?? README.md\n(mock shell_exec completed in 18ms)"
      : "Found 4 matching symbols across src/protocol/types.ts and src/state/reducer.ts"
    let toolIsError = false

    if (wantsApproval && this.approvalHandler) {
      const decision = await this.approvalHandler({
        sessionId,
        toolName,
        callId,
        reason: `Execute command in ${this.cwd}: git status --short`,
      })
      if (decision.outcome !== "allowed-once") {
        toolIsError = true
        toolOutput = `Tool execution ${decision.outcome} by user.`
      }
    } else {
      await this.delay(this.stepDelayMs)
    }

    if (this.closed) return

    this.emitEvent(sessionId, {
      type: "tool/result",
      data: {
        turn,
        step: 1,
        message: {
          id: `tool_${randomUUID().slice(0, 8)}`,
          role: "tool",
          toolCallId: callId,
          isError: toolIsError,
          content: [{ type: "text", text: toolOutput }],
          source: { kind: "tool", callId },
        },
        ...(toolIsError
          ? { error: { name: "ApprovalDeniedError", code: "APPROVAL_REJECTED", reason: toolOutput } }
          : {}),
      },
    })

    await this.delay(this.stepDelayMs)
    if (this.closed) return

    const reasoning = [
      `Analyzing prompt: "${promptText.slice(0, 80)}"`,
      `Tool \`${toolName}\` finished (${toolIsError ? "rejected" : "ok"}).`,
      "Synthesizing a concise Markdown response for the DeepSeek Harness TUI.",
    ].join("\n")

    const reply = toolIsError
      ? [
          `Understood — I skipped \`${toolName}\` because the approval request was **not granted**.`,
          "",
          "You can ask another question or try a read-only query, or run `/help` to see all TUI commands.",
        ].join("\n")
      : [
          `Here is a mock **DeepSeek Harness** response for: \`${promptText}\``,
          "",
          "### What just happened on the wire",
          `- Sent \`session/query\` on session \`${sessionId}\``,
          `- Executed tool \`${toolName}\` (\`${callId}\`)`,
          "- Rendered reasoning + Markdown reply via **vercel-labs/tui**",
          "",
          "```ts",
          `// Connect to a live dsh runtime instead of --mock:`,
          `// dsh-tui --bin dsh --profile sdk --model ${this.model}`,
          "```",
          "",
          "Tip: mention **`run`** or **`test`** in a prompt to trigger an interactive `approval/request` dialog!",
        ].join("\n")

    this.emitEvent(sessionId, {
      type: "assistant/message",
      data: {
        turn,
        step: 1,
        message: {
          id: `asst_${randomUUID().slice(0, 8)}`,
          role: "assistant",
          content: [
            { type: "reasoning", text: reasoning },
            { type: "text", text: reply },
          ],
          source: { kind: "model", provider: this.provider, model: this.model },
        },
        stream: [],
        usage: {
          inputTokens: 420 + promptText.length * 2,
          outputTokens: 165,
          reasoningTokens: 48,
          cacheReadTokens: 128,
          totalTokens: 585 + promptText.length * 2,
        },
      },
    })

    this.emitEvent(sessionId, { type: "step/end", data: { turn, step: 1 } })
    this.emitEvent(sessionId, { type: "turn/end", data: { turn, reason: { kind: "completed" } } })
    this.emit({ method: "session.status", params: { sessionId, status: "idle" } })
  }
}
