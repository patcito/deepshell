import { spawn } from "node:child_process"
import { unlink } from "node:fs/promises"
import { createConnection } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveDshHome } from "../auth/credentials.ts"
import { SocketHarnessClient } from "./socket-client.ts"

export function resolveDaemonSocketPath(
  dshHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveDshHome(dshHome, env), "run", "dsh-tui-daemon.sock")
}

export function isDaemonReachable(socketPath: string, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection(socketPath)
    const timer = setTimeout(() => {
      socket.destroy()
      resolveProbe(false)
    }, timeoutMs)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.end()
      socket.destroy()
      resolveProbe(true)
    })
    socket.once("error", () => {
      clearTimeout(timer)
      socket.destroy()
      resolveProbe(false)
    })
  })
}

export interface EnsureDaemonOptions {
  socketPath?: string
  dshHome?: string
  bin?: string
  profile?: string
  cwd?: string
  patches?: string[]
  /** Override daemon entry script (used in unit tests). */
  entryPath?: string
  /** Max time to wait for daemon socket readiness (ms, default 6_000). */
  timeoutMs?: number
}

/**
 * Ensure the detached `dsh-tui` background daemon is running and listening on
 * its owner-only Unix domain socket. If already running, reuses it immediately;
 * otherwise spawns a detached background process (`child.unref()`) and polls
 * until ready.
 */
export async function ensureDaemonRunning(
  options: EnsureDaemonOptions = {},
): Promise<{ socketPath: string; started: boolean }> {
  const socketPath = options.socketPath ?? resolveDaemonSocketPath(options.dshHome)
  if (await isDaemonReachable(socketPath)) {
    return { socketPath, started: false }
  }

  // Clean up any stale socket file left by an earlier crash
  try {
    await unlink(socketPath)
  } catch {
    // ignore
  }

  const entryPath =
    options.entryPath ?? fileURLToPath(new URL("./entry.ts", import.meta.url))
  const args = [entryPath, "--socket", socketPath]
  if (options.bin) args.push("--bin", options.bin)
  if (options.profile) args.push("--profile", options.profile)
  if (options.cwd) args.push("--cwd", options.cwd)
  if (options.dshHome) args.push("--dsh-home", options.dshHome)
  for (const patch of options.patches ?? []) {
    args.push("--patch", patch)
  }

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: process.env,
  })
  child.unref()

  const deadline = Date.now() + (options.timeoutMs ?? 6_000)
  while (Date.now() < deadline) {
    if (await isDaemonReachable(socketPath, 150)) {
      return { socketPath, started: true }
    }
    await new Promise((r) => setTimeout(r, 60))
  }

  throw new Error(`Timed out waiting for dsh-tui daemon at ${socketPath}`)
}

export async function stopRunningDaemon(options?: {
  socketPath?: string
  dshHome?: string
}): Promise<boolean> {
  const socketPath = options?.socketPath ?? resolveDaemonSocketPath(options?.dshHome)
  if (!(await isDaemonReachable(socketPath))) {
    return false
  }
  const client = new SocketHarnessClient(socketPath)
  try {
    await client.shutdownDaemon()
    return true
  } catch {
    return false
  } finally {
    await client.close()
  }
}

export async function getRunningDaemonStatus(options?: {
  socketPath?: string
  dshHome?: string
}): Promise<Record<string, unknown> | null> {
  const socketPath = options?.socketPath ?? resolveDaemonSocketPath(options?.dshHome)
  if (!(await isDaemonReachable(socketPath))) {
    return null
  }
  const client = new SocketHarnessClient(socketPath)
  try {
    return await client.getDaemonStatus()
  } catch {
    return null
  } finally {
    await client.close()
  }
}
