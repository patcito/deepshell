import type {
  ApprovalRequestParams,
  ApprovalRequestResult,
  HarnessNotification,
  InitializeParams,
  InitializeResult,
  SdkPromptContentBlock,
  SdkUserQuestionRequest,
  SdkUserQuestionResult,
  SessionQueryResult,
} from "../protocol/index.ts"

export type NotificationListener = (notification: HarnessNotification) => void
export type ApprovalRequestHandler = (
  params: ApprovalRequestParams,
) => Promise<ApprovalRequestResult>
export type UserQuestionHandler = (
  params: SdkUserQuestionRequest,
  context: { signal: AbortSignal },
) => Promise<SdkUserQuestionResult>

export interface HarnessClientOptions {
  /** Path to the `dsh` executable (defaults to `dsh` on PATH). */
  bin?: string
  /** Optional explicit command/args override (primarily for tests or custom launchers). */
  command?: string
  args?: string[]
  /** `dsh` profile name (defaults to `"sdk"`). */
  profile?: string
  /** Optional Cordis patch files passed via `--patch`. */
  patches?: string[]
  /** Working directory for the spawned subprocess. */
  cwd?: string
  /** Optional `DSH_HOME` override. */
  dshHome?: string
  /** Environment variables for the subprocess. */
  env?: NodeJS.ProcessEnv
  /** Timeout for `initialize` handshake (ms, default 15_000). */
  initializeTimeoutMs?: number
  /** Timeout for ordinary JSON-RPC requests (ms, default 60_000). */
  requestTimeoutMs?: number
  /** Timeout for `shutdown` RPC before EOF/SIGTERM fallback (ms, default 1_500). */
  shutdownTimeoutMs?: number
}

export interface HarnessClientLike {
  initialize(params: InitializeParams): Promise<InitializeResult>
  query(
    sessionId: string,
    input: string | SdkPromptContentBlock[],
    options?: { timeZone?: string },
  ): Promise<SessionQueryResult>
  prompt(
    sessionId: string,
    contentBlocks: SdkPromptContentBlock[],
    options?: { timeZone?: string },
  ): Promise<string>
  resumeSession(sessionId: string, options?: { permissionMode?: string }): Promise<void>
  waitSession(sessionId: string): Promise<void>
  getWorkingDirectory(sessionId: string): Promise<string>
  setWorkingDirectory(sessionId: string, path: string): Promise<string>
  onNotification(listener: NotificationListener): () => void
  onApprovalRequest(handler: ApprovalRequestHandler): void
  onUserQuestion(handler: UserQuestionHandler): void
  onStderr(listener: (line: string) => void): () => void
  onExit(listener: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void): () => void
  close(): Promise<void>
}
