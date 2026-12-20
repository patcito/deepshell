#!/usr/bin/env node
import { resolve } from "node:path"
import {
  DEFAULT_DSH_WEB_URL,
  detectRunningDsh,
  HttpHarnessClient,
  MockHarnessClient,
  resolveDshBinary,
  SubprocessHarnessClient,
  type HarnessClientLike,
} from "./client/index.ts"
import {
  formatSessionsTable,
  listPersistedSessions,
  pickLatestSession,
  resolveWorkspaceTarget,
} from "./config/index.ts"
import {
  ensureDaemonRunning,
  getRunningDaemonStatus,
  resolveDaemonSocketPath,
  SocketHarnessClient,
  stopRunningDaemon,
  type EnsureDaemonOptions,
} from "./daemon/index.ts"
import { startTuiApp } from "./ui/index.ts"

export const VERSION = "0.1.0"

export interface CliOptions {
  help: boolean
  version: boolean
  mock: boolean
  spawn: boolean
  listSessions: boolean
  json: boolean
  continueLatest: boolean
  daemonAction?: "status" | "stop"
  bin: string
  url?: string
  token?: string
  profile: string
  cwd: string
  workspace?: string
  provider: string
  model: string
  session?: string
  resume: boolean
  dshHome?: string
  patches: string[]
}

export function formatHelp(): string {
  return [
    `dsh-tui v${VERSION} — Native terminal UI for DeepSeek Harness (dsh) built with vercel-labs/tui`,
    "",
    "Usage:",
    "  dsh-tui [options]",
    "  dsh-tui sessions [--json]      List persisted sessions and exit",
    "  dsh-tui ls [--json]            Alias for 'dsh-tui sessions'",
    "  dsh-tui resume [session-id]    Resume latest session (or specific session-id)",
    "  dsh-tui daemon status [--json] Show background daemon status",
    "  dsh-tui daemon stop            Stop the background daemon",
    "",
    "Options:",
    "  -c, --continue         Resume the most recently updated session",
    "  --latest               Alias for --continue",
    "  --list-sessions        List persisted sessions and exit",
    "  --json                 Output JSON (with sessions / ls / daemon status)",
    "  --mock                 Run with built-in mock dsh runtime (no dsh install required)",
    "  --url <url>            Attach to an HTTP JSON-RPC dsh bridge (or set DSH_URL)",
    "  --token <token>        Bearer token for --url authentication (or set DSH_TOKEN)",
    "  --no-detach, --spawn   Run dsh --profile sdk directly on stdio (do not use background daemon)",
    "  --bin <path>           Path to dsh executable (or set DSH_BIN; auto-discovers ~/.local/share/dsh/...)",
    "  --profile <name>       dsh profile to boot (default: sdk)",
    "  --cwd <dir>            Working directory for the session (default: current directory)",
    "  --workspace <name|dir> Start in a registered workspace (by name, id, or path)",
    "  --provider <id>        LLM provider route (default: deepseek-account, or deepseek-official if DEEPSEEK_API_KEY is set)",
    "  --model <name>         Model id (default: deepseek-flash)",
    "  --session <id>         Explicit session id to use or resume",
    "  --resume               Resume --session <id> (or latest session when --session is omitted)",
    "  --dsh-home <dir>       Override DSH_HOME for the dsh subprocess",
    "  --patch <file>         Additional Cordis patch file (repeatable)",
    "  -h, --help             Show this help message",
    "  -v, --version          Show version",
    "",
    "Examples:",
    "  dsh-tui",
    "  dsh-tui sessions",
    "  dsh-tui --continue",
    "  dsh-tui resume my-session",
    "  dsh-tui daemon status",
    "  dsh-tui --mock",
  ].join("\n")
}

export function parseCliArgs(
  argv: readonly string[],
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): CliOptions {
  const hasApiKey = Boolean(env.DEEPSEEK_API_KEY?.trim())
  const opts: CliOptions = {
    help: false,
    version: false,
    mock: false,
    spawn: false,
    listSessions: false,
    json: false,
    continueLatest: false,
    bin: "dsh",
    ...(env.DSH_URL?.trim() ? { url: env.DSH_URL.trim() } : {}),
    ...(env.DSH_TOKEN?.trim() ? { token: env.DSH_TOKEN.trim() } : {}),
    profile: "sdk",
    cwd: resolve(cwd),
    provider: hasApiKey ? "deepseek-official" : "deepseek-account",
    model: "deepseek-flash",
    resume: false,
    patches: [],
  }

  const nextValue = (flag: string, index: number): string => {
    const val = argv[index + 1]
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`)
    }
    return val
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    // Positional subcommands: sessions, ls, resume [id], daemon status|stop
    if (i === 0 && (arg === "sessions" || arg === "ls")) {
      opts.listSessions = true
      continue
    }
    if (i === 0 && arg === "daemon") {
      const sub = argv[i + 1]
      if (sub === "status" || sub === "stop") {
        opts.daemonAction = sub
        i += 1
        continue
      }
      if (sub === undefined || sub.startsWith("-")) {
        opts.daemonAction = "status"
        continue
      }
      throw new Error(`Unknown daemon subcommand: ${sub} (expected 'status' or 'stop')`)
    }
    if (i === 0 && arg === "resume") {
      opts.resume = true
      const maybeId = argv[i + 1]
      if (maybeId !== undefined && !maybeId.startsWith("-")) {
        opts.session = maybeId
        i += 1
      } else {
        opts.continueLatest = true
      }
      continue
    }

    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true
        break
      case "-v":
      case "--version":
        opts.version = true
        break
      case "--mock":
        opts.mock = true
        break
      case "--spawn":
      case "--no-detach":
        opts.spawn = true
        break
      case "--list-sessions":
        opts.listSessions = true
        break
      case "--json":
        opts.json = true
        break
      case "-c":
      case "--continue":
      case "--latest":
        opts.continueLatest = true
        opts.resume = true
        break
      case "--resume":
        opts.resume = true
        break
      case "--bin":
        opts.bin = nextValue("--bin", i)
        i += 1
        break
      case "--url":
        opts.url = nextValue("--url", i)
        i += 1
        break
      case "--token":
        opts.token = nextValue("--token", i)
        i += 1
        break
      case "--profile":
        opts.profile = nextValue("--profile", i)
        i += 1
        break
      case "--cwd":
        opts.cwd = resolve(cwd, nextValue("--cwd", i))
        i += 1
        break
      case "--workspace":
        opts.workspace = nextValue("--workspace", i)
        i += 1
        break
      case "--provider":
        opts.provider = nextValue("--provider", i)
        i += 1
        break
      case "--model":
        opts.model = nextValue("--model", i)
        i += 1
        break
      case "--session":
        opts.session = nextValue("--session", i)
        i += 1
        break
      case "--dsh-home":
        opts.dshHome = resolve(cwd, nextValue("--dsh-home", i))
        i += 1
        break
      case "--patch":
        opts.patches.push(nextValue("--patch", i))
        i += 1
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }

  // `--resume` without `--session` intuitively resumes the latest session
  if (opts.resume && !opts.session) {
    opts.continueLatest = true
  }

  return opts
}

export interface ResolveClientDeps {
  detectWeb?: typeof detectRunningDsh
  ensureDaemon?: (options: EnsureDaemonOptions) => Promise<{ socketPath: string; started: boolean }>
}

export async function resolveClient(
  options: CliOptions,
  deps: ResolveClientDeps = {},
): Promise<{
  client: HarnessClientLike
  clientFactory: () => HarnessClientLike
  connectionMode: string
  startupNotice?: string
}> {
  if (options.mock) {
    const factory = (): HarnessClientLike => new MockHarnessClient()
    return { client: factory(), clientFactory: factory, connectionMode: "mock" }
  }

  // Explicit --url / DSH_URL attaches directly over HTTP JSON-RPC.
  if (options.url && !options.spawn) {
    const url = options.url
    const hostPort = (() => {
      try {
        const u = new URL(url)
        return u.port ? `${u.hostname}:${u.port}` : u.hostname
      } catch {
        return url
      }
    })()
    const factory = (): HarnessClientLike => new HttpHarnessClient({ url, token: options.token })
    return {
      client: factory(),
      clientFactory: factory,
      connectionMode: `attached:${hostPort}`,
    }
  }

  let startupNotice: string | undefined
  let connectionMode = "sdk-stdio"
  let webHostPort: string | undefined

  const resolvedBin = resolveDshBinary({ explicitBin: options.bin })
  const detectWeb = deps.detectWeb ?? detectRunningDsh
  const ensureDaemon = deps.ensureDaemon ?? ensureDaemonRunning

  if (!options.spawn) {
    const probe = await detectWeb({ url: DEFAULT_DSH_WEB_URL })
    if (probe.detected) {
      if (probe.kind === "http-jsonrpc") {
        const factory = (): HarnessClientLike =>
          new HttpHarnessClient({ url: probe.url, token: options.token })
        return {
          client: factory(),
          clientFactory: factory,
          connectionMode: `attached:${probe.hostPort}`,
        }
      }
      webHostPort = probe.hostPort
    }

    // Detach by default: connect to (or auto-start) the lightweight background dsh-tui daemon
    // so turns keep running even after quitting dsh-tui and even when dsh web is not running.
    try {
      const { socketPath, started } = await ensureDaemon({
        bin: resolvedBin,
        profile: options.profile,
        cwd: options.cwd,
        patches: options.patches,
        ...(options.dshHome ? { dshHome: options.dshHome } : {}),
      })
      const factory = (): HarnessClientLike => new SocketHarnessClient(socketPath)
      const mode = webHostPort ? `daemon · web:${webHostPort}` : "daemon"
      const notice = started
        ? "Started detached background daemon — quitting dsh-tui leaves active turns running (reattach with `dsh-tui -c`)."
        : "Attached to running background daemon — quitting dsh-tui detaches cleanly."
      return {
        client: factory(),
        clientFactory: factory,
        connectionMode: mode,
        startupNotice: notice,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      connectionMode = webHostPort ? `sdk-stdio · web:${webHostPort}` : "sdk-stdio"
      startupNotice = `Background daemon unavailable (${reason}); fell back to direct dsh --profile sdk.`
    }
  }

  const factory = (): HarnessClientLike =>
    new SubprocessHarnessClient({
      bin: resolvedBin,
      profile: options.profile,
      cwd: options.cwd,
      patches: options.patches,
      ...(options.dshHome ? { dshHome: options.dshHome } : {}),
    })
  return {
    client: factory(),
    clientFactory: factory,
    connectionMode,
    ...(startupNotice ? { startupNotice } : {}),
  }
}

export async function main(): Promise<void> {
  process.title = "dsh-tui"

  let options: CliOptions
  try {
    options = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run with --help for usage.")
    process.exitCode = 1
    return
  }

  if (options.help) {
    console.log(formatHelp())
    return
  }
  if (options.version) {
    console.log(VERSION)
    return
  }

  if (options.daemonAction === "status") {
    const socketPath = resolveDaemonSocketPath(options.dshHome)
    const status = await getRunningDaemonStatus({ socketPath })
    if (options.json) {
      console.log(JSON.stringify({ running: status !== null, socketPath, status }, null, 2))
    } else if (!status) {
      console.log(`dsh-tui daemon is not running (${socketPath}).`)
    } else {
      const sessions = Array.isArray(status.activeSessions) ? status.activeSessions : []
      console.log(
        [
          `dsh-tui daemon: running (pid ${String(status.pid ?? "?")})`,
          `socket:         ${socketPath}`,
          `clients:        ${String(status.connectedClients ?? 0)}`,
          `sessions:       ${sessions.length}`,
        ].join("\n"),
      )
    }
    return
  }

  if (options.daemonAction === "stop") {
    const socketPath = resolveDaemonSocketPath(options.dshHome)
    const stopped = await stopRunningDaemon({ socketPath })
    console.log(
      stopped
        ? `Stopped dsh-tui daemon (${socketPath}).`
        : `dsh-tui daemon is not running (${socketPath}).`,
    )
    return
  }

  if (options.listSessions) {
    const sessions = await listPersistedSessions({ dshHome: options.dshHome })
    if (options.json) {
      console.log(JSON.stringify(sessions, null, 2))
    } else {
      console.log(formatSessionsTable(sessions))
    }
    return
  }

  let extraNotice: string | undefined
  if (options.continueLatest && !options.session) {
    // Prefer an actively running session in the background daemon (even before disk flush)
    if (!options.mock && !options.spawn) {
      const daemonStatus = await getRunningDaemonStatus({ dshHome: options.dshHome })
      const activeList = Array.isArray(daemonStatus?.activeSessions)
        ? (daemonStatus.activeSessions as Array<{ sessionId?: string; status?: string }>)
        : []
      const runningSession = activeList.find(
        (s) => s.status === "running" && typeof s.sessionId === "string" && s.sessionId.length > 0,
      )
      if (runningSession?.sessionId) {
        options.session = runningSession.sessionId
        options.resume = true
      }
    }
    if (!options.session) {
      const sessions = await listPersistedSessions({ dshHome: options.dshHome })
      const latest = pickLatestSession(sessions)
      if (latest) {
        options.session = latest.id
        options.resume = true
        if (!options.workspace && latest.cwd) {
          options.cwd = latest.cwd
        }
      } else {
        options.resume = false
        extraNotice = "No previous sessions found — started a fresh session."
      }
    }
  }

  if (options.workspace) {
    const resolvedWs = await resolveWorkspaceTarget(options.workspace, {
      dshHome: options.dshHome,
      cwd: options.cwd,
    })
    options.cwd = resolvedWs.path
  }

  const { client, clientFactory, connectionMode, startupNotice } = await resolveClient(options)
  const combinedNotice = [startupNotice, extraNotice].filter(Boolean).join(" ") || undefined

  await startTuiApp({
    client,
    clientFactory,
    cwd: options.cwd,
    ...(options.dshHome ? { dshHome: options.dshHome } : {}),
    provider: options.provider,
    model: options.model,
    sessionId: options.session,
    resume: options.resume,
    mock: options.mock,
    connectionMode,
    startupNotice: combinedNotice,
  })
}

const isMain =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/index.ts") || process.argv[1].endsWith("\\index.ts"))

if (isMain) {
  void main()
}
