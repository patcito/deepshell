#!/usr/bin/env node
import { resolve } from "node:path"
import { resolveDshBinary, SubprocessHarnessClient } from "../client/index.ts"
import { resolveDaemonSocketPath } from "./launcher.ts"
import { DaemonAlreadyRunningError, DshTuiDaemonServer } from "./server.ts"

function parseDaemonArgs(argv: readonly string[]): {
  socketPath: string
  bin?: string
  profile: string
  cwd: string
  dshHome?: string
  patches: string[]
} {
  let socketPath: string | undefined
  let bin: string | undefined
  let profile = "sdk"
  let cwd = process.cwd()
  let dshHome: string | undefined
  const patches: string[] = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === "--socket" && next) {
      socketPath = next
      i += 1
    } else if (arg === "--bin" && next) {
      bin = next
      i += 1
    } else if (arg === "--profile" && next) {
      profile = next
      i += 1
    } else if (arg === "--cwd" && next) {
      cwd = resolve(next)
      i += 1
    } else if (arg === "--dsh-home" && next) {
      dshHome = resolve(next)
      i += 1
    } else if (arg === "--patch" && next) {
      patches.push(next)
      i += 1
    }
  }

  return {
    socketPath: socketPath ?? resolveDaemonSocketPath(dshHome),
    ...(bin ? { bin } : {}),
    profile,
    cwd,
    ...(dshHome ? { dshHome } : {}),
    patches,
  }
}

async function run(): Promise<void> {
  process.title = "dsh-tui-daemon"
  const opts = parseDaemonArgs(process.argv.slice(2))
  const resolvedBin = resolveDshBinary({ explicitBin: opts.bin })
  const createClient = (): SubprocessHarnessClient =>
    new SubprocessHarnessClient({
      bin: resolvedBin,
      profile: opts.profile,
      cwd: opts.cwd,
      patches: opts.patches,
      ...(opts.dshHome ? { dshHome: opts.dshHome } : {}),
    })

  const daemon = new DshTuiDaemonServer({
    socketPath: opts.socketPath,
    client: createClient(),
    clientFactory: createClient,
    onShutdown: () => {
      process.exit(0)
    },
  })

  const handleSignal = (): void => {
    void daemon.stop()
  }
  process.once("SIGTERM", handleSignal)
  process.once("SIGINT", handleSignal)

  try {
    await daemon.start()
  } catch (err) {
    if (err instanceof DaemonAlreadyRunningError) {
      await daemon.stop()
      process.exit(0)
    }
    throw err
  }
}

void run().catch((err) => {
  console.error(err)
  process.exit(1)
})
