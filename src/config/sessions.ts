import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { resolveDshHome } from "../auth/credentials.ts"

export interface PersistedSessionInfo {
  readonly id: string
  readonly title?: string
  readonly preview?: string
  readonly cwd?: string
  readonly origin?: string
  readonly createdAt: number
  readonly updatedAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function decodeSessionDirName(encoded: string): string {
  try {
    return decodeURIComponent(encoded)
  } catch {
    return encoded
  }
}

function sessionFileRank(filename: string): number {
  const m = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/.exec(filename)
  if (!m) return -1
  const ver = m[1] ? Number.parseInt(m[1], 10) : 0
  const compressedBonus = filename.endsWith(".zstd") ? 0.5 : 0
  return ver + compressedBonus
}

function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").trim()
}

function extractFirstText(content: unknown): string {
  if (!Array.isArray(content)) return ""
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      const cleaned = stripReminders(block.text)
      if (cleaned) return cleaned
    }
  }
  return ""
}

function parseSessionText(
  rawText: string,
  fallbackId: string,
  mtimeMs: number,
): PersistedSessionInfo | null {
  let id = fallbackId
  let createdAt = Math.round(mtimeMs)
  let updatedAt = Math.round(mtimeMs)
  let cwd: string | undefined
  let origin: string | undefined
  let title: string | undefined
  let preview: string | undefined

  const lines = rawText.split(/\r?\n/)
  let headerParsed = false

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue

    // First line is the SessionHeader (version, id, createdAt, cwd?, origin?)
    if (!headerParsed && typeof parsed.id === "string" && !("type" in parsed)) {
      headerParsed = true
      id = parsed.id
      if (typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)) {
        createdAt = parsed.createdAt
      }
      if (typeof parsed.cwd === "string" && parsed.cwd) {
        cwd = parsed.cwd
      }
      if (typeof parsed.origin === "string" && parsed.origin) {
        origin = parsed.origin
      }
      continue
    }

    // Subsequent lines are SessionEvent envelopes
    if (typeof parsed.time === "number" && Number.isFinite(parsed.time) && parsed.time > updatedAt) {
      updatedAt = parsed.time
    }
    const evType = parsed.type
    const data = isRecord(parsed.data) ? parsed.data : undefined
    if (evType === "session/title" && data && typeof data.title === "string" && data.title.trim()) {
      title = data.title.trim()
    } else if (evType === "working-directory/change" && data && typeof data.cwd === "string" && data.cwd) {
      cwd = data.cwd
    } else if (evType === "user/message" && !preview && data) {
      const source = isRecord(data.source) ? data.source : undefined
      const sourceKind = typeof source?.kind === "string" ? source.kind : undefined
      if (sourceKind === undefined || sourceKind === "user" || sourceKind === "sdk-user") {
        const text = extractFirstText(data.content)
        if (text) {
          preview = text.replace(/\s+/g, " ").slice(0, 80)
        }
      }
    }
  }

  return {
    id,
    ...(title ? { title } : {}),
    ...(preview ? { preview } : {}),
    ...(cwd ? { cwd } : {}),
    ...(origin ? { origin } : {}),
    createdAt,
    updatedAt,
  }
}

async function readSessionFile(
  filePath: string,
  fallbackId: string,
): Promise<PersistedSessionInfo | null> {
  try {
    const st = await stat(filePath)
    const rawBuf = await readFile(filePath)
    const text = filePath.endsWith(".zstd")
      ? zstdDecompressSync(rawBuf).toString("utf8")
      : rawBuf.toString("utf8")
    return parseSessionText(text, fallbackId, st.mtimeMs)
  } catch {
    return null
  }
}

/**
 * List persisted `dsh` sessions under `<DSH_HOME>/sessions/` (both raw `.jsonl`
 * and Zstandard-compressed `.jsonl.zstd`), sorted newest-first by `updatedAt`.
 */
export async function listPersistedSessions(options?: {
  dshHome?: string
  env?: NodeJS.ProcessEnv
  includeSubagents?: boolean
}): Promise<PersistedSessionInfo[]> {
  const sessionsRoot = join(resolveDshHome(options?.dshHome, options?.env), "sessions")
  let projectDirs: string[]
  try {
    projectDirs = await readdir(sessionsRoot)
  } catch {
    return []
  }

  const found: PersistedSessionInfo[] = []
  for (const projectDir of projectDirs) {
    const projectPath = join(sessionsRoot, projectDir)
    let sessionDirs: string[]
    try {
      sessionDirs = await readdir(projectPath)
    } catch {
      continue
    }

    for (const sessionDir of sessionDirs) {
      const sessionPath = join(projectPath, sessionDir)
      let files: string[]
      try {
        files = await readdir(sessionPath)
      } catch {
        continue
      }

      let bestFile: string | undefined
      let bestRank = -1
      for (const f of files) {
        const rank = sessionFileRank(f)
        if (rank > bestRank) {
          bestRank = rank
          bestFile = f
        }
      }
      if (!bestFile) continue

      const info = await readSessionFile(join(sessionPath, bestFile), decodeSessionDirName(sessionDir))
      if (!info) continue
      if (!options?.includeSubagents && info.origin === "subagent") continue
      found.push(info)
    }
  }

  found.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
  return found
}

export function pickLatestSession(
  sessions: readonly PersistedSessionInfo[],
): PersistedSessionInfo | null {
  return sessions[0] ?? null
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDays = Math.floor(diffHr / 24)
  if (diffDays < 30) return `${diffDays}d ago`
  return new Date(timestampMs).toISOString().slice(0, 10)
}

export function formatSessionsTable(
  sessions: readonly PersistedSessionInfo[],
  nowMs = Date.now(),
): string {
  if (sessions.length === 0) {
    return "No sessions found."
  }

  const rows = sessions.map((s) => ({
    id: s.id,
    updated: formatRelativeTime(s.updatedAt, nowMs),
    label: s.title ?? s.preview ?? "(untitled)",
    cwd: s.cwd ?? "-",
  }))

  const idW = Math.max("SESSION ID".length, ...rows.map((r) => r.id.length))
  const updW = Math.max("UPDATED".length, ...rows.map((r) => r.updated.length))
  const lblW = Math.min(44, Math.max("TITLE".length, ...rows.map((r) => r.label.length)))

  const trimCol = (val: string, w: number): string =>
    val.length <= w ? val.padEnd(w) : `${val.slice(0, Math.max(1, w - 1))}…`

  const header = `${"SESSION ID".padEnd(idW)}  ${"UPDATED".padEnd(updW)}  ${"TITLE".padEnd(lblW)}  CWD`
  const sep = `${"-".repeat(idW)}  ${"-".repeat(updW)}  ${"-".repeat(lblW)}  ---`
  const body = rows.map(
    (r) =>
      `${r.id.padEnd(idW)}  ${r.updated.padEnd(updW)}  ${trimCol(r.label, lblW)}  ${r.cwd}`,
  )
  return [header, sep, ...body].join("\n")
}
