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
    "",
    "Options:",
    "  -c, --continue         Resume the most recently updated session",
    "  --latest               Alias for --continue",
    "  --list-sessions        List persisted sessions and exit",
    "  --json                 Output JSON (with sessions / ls / --list-sessions)",
    "  --mock                 Run with built-in mock dsh runtime (no dsh install required)",
    "  --url <url>            Attach to an HTTP JSON-RPC dsh bridge (or set DSH_URL)",
    "  --token <token>        Bearer token for --url authentication (or set DSH_TOKEN)",
    "  --spawn                Skip daemon detection and directly spawn dsh --profile sdk",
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
    // Positional subcommands: sessions, ls, resume [id]
    if (i === 0 && (arg === "sessions" || arg === "ls")) {
      opts.listSessions = true
      continue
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

async function resolveClient(options: CliOptions): Promise<{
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

  if (!options.spawn) {
    const probe = await detectRunningDsh({ url: DEFAULT_DSH_WEB_URL })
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
      // `dsh --profile web` is running on 127.0.0.1:3080 (authenticated Typert WS).
      // Spawning `dsh --profile sdk` shares the exact same ~/.dsh session store & credentials.
      connectionMode = `sdk-stdio · web:${probe.hostPort}`
      startupNotice = `Detected running dsh web daemon at ${probe.url} — connected via dsh --profile sdk sharing the same ~/.dsh session store.`
    }
  }

  const resolvedBin = resolveDshBinary({ explicitBin: options.bin })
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
