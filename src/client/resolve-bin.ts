import { accessSync, constants } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"

export interface ResolveDshBinaryOptions {
  /** Explicit `--bin` value passed on the CLI. */
  explicitBin?: string
  /** Environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv
  /** Home directory (defaults to `os.homedir()`). */
  homeDir?: string
  /** Injectable executable check for deterministic unit tests. */
  isExecutable?: (filePath: string) => boolean
}

export function defaultIsExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function standardDshCandidatePaths(homeDir: string): string[] {
  return [
    join(homeDir, ".local", "share", "dsh", "node_modules", ".bin", "dsh"),
    join(homeDir, ".local", "bin", "dsh"),
    "/usr/local/bin/dsh",
    "/opt/homebrew/bin/dsh",
  ]
}

/**
 * Resolve the `dsh` executable path:
 * 1. Explicit `--bin` argument (if provided and not the default `"dsh"` sentinel)
 * 2. `DSH_BIN` environment variable
 * 3. `dsh` found on `PATH`
 * 4. Standard local install locations (`~/.local/share/dsh/node_modules/.bin/dsh`,
 *    `~/.local/bin/dsh`, `/usr/local/bin/dsh`, `/opt/homebrew/bin/dsh`)
 * 5. Fallback to `"dsh"` so spawn produces a clear ENOENT error.
 */
export function resolveDshBinary(options: ResolveDshBinaryOptions = {}): string {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const isExecutable = options.isExecutable ?? defaultIsExecutable

  const explicit = options.explicitBin?.trim()
  if (explicit && explicit !== "dsh") {
    return explicit
  }

  const envBin = env.DSH_BIN?.trim()
  if (envBin) {
    return envBin
  }

  const pathVar = env.PATH ?? ""
  const binNames = process.platform === "win32" ? ["dsh.cmd", "dsh.exe", "dsh"] : ["dsh"]
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue
    for (const name of binNames) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) {
        return candidate
      }
    }
  }

  for (const candidate of standardDshCandidatePaths(homeDir)) {
    if (isExecutable(candidate)) {
      return candidate
    }
  }

  return "dsh"
}
