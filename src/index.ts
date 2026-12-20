#!/usr/bin/env node
import { resolve } from "node:path"
import { MockHarnessClient, SubprocessHarnessClient } from "./client/index.ts"
import { startTuiApp } from "./ui/index.ts"

export const VERSION = "0.1.0"

export interface CliOptions {
  help: boolean
  version: boolean
  mock: boolean
  bin: string
  profile: string
  cwd: string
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
    "",
    "Options:",
    "  --mock                 Run with built-in mock dsh runtime (no dsh install required)",
    "  --bin <path>           Path to dsh executable (default: dsh)",
    "  --profile <name>       dsh profile to boot (default: sdk)",
    "  --cwd <dir>            Working directory for the session (default: current directory)",
    "  --provider <id>        LLM provider route (default: deepseek-official)",
    "  --model <name>         Model id (default: deepseek-v4-flash)",
    "  --session <id>         Explicit session id to use or resume",
    "  --resume               Call session/resume for --session before prompting",
    "  --dsh-home <dir>       Override DSH_HOME for the dsh subprocess",
    "  --patch <file>         Additional Cordis patch file (repeatable)",
    "  -h, --help             Show this help message",
    "  -v, --version          Show version",
    "",
    "Examples:",
    "  node src/index.ts --mock",
    "  node src/index.ts --bin dsh --profile sdk --model deepseek-v4-flash",
    "  node src/index.ts --session my-session --resume",
  ].join("\n")
}

export function parseCliArgs(argv: readonly string[], cwd = process.cwd()): CliOptions {
  const opts: CliOptions = {
    help: false,
    version: false,
    mock: false,
    bin: "dsh",
    profile: "sdk",
    cwd: resolve(cwd),
    provider: "deepseek-official",
    model: "deepseek-v4-flash",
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
      case "--resume":
        opts.resume = true
        break
      case "--bin":
        opts.bin = nextValue("--bin", i)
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

  if (opts.resume && !opts.session) {
    throw new Error("--resume requires --session <id>")
  }

  return opts
}

async function main(): Promise<void> {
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

  const client = options.mock
    ? new MockHarnessClient()
    : new SubprocessHarnessClient({
        bin: options.bin,
        profile: options.profile,
        cwd: options.cwd,
        patches: options.patches,
        ...(options.dshHome ? { dshHome: options.dshHome } : {}),
      })

  await startTuiApp({
    client,
    cwd: options.cwd,
    provider: options.provider,
    model: options.model,
    sessionId: options.session,
    resume: options.resume,
    mock: options.mock,
  })
}

const isMain =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/index.ts") ||
    process.argv[1].endsWith("\\index.ts") ||
    process.argv[1].endsWith("dsh-tui"))

if (isMain) {
  void main()
}
