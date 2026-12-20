import { randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { resolveDshHome } from "../auth/credentials.ts"

export const WORKSPACE_UNIT_NAME = "workspace"
export const WORKSPACE_UNIT_VERSION = 2

export interface WorkspaceRecord {
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

export interface WorkspaceInfo {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly sessionCount: number
  readonly exists: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

interface WorkspaceUnitDocument {
  unit: { name: string; version: number }
  global: {
    initialized: boolean
    workspaceIds: string[]
    archivedSessionIds?: string[]
    pinnedSessionIds?: string[]
    [key: string]: unknown
  }
  tables: {
    workspaces: Record<string, WorkspaceRecord>
    [key: string]: Record<string, unknown>
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function resolveWorkspaceFilePath(
  dshHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveDshHome(dshHome, env), "storages", `${WORKSPACE_UNIT_NAME}.json`)
}

function emptyWorkspaceDocument(): WorkspaceUnitDocument {
  return {
    unit: { name: WORKSPACE_UNIT_NAME, version: WORKSPACE_UNIT_VERSION },
    global: {
      initialized: true,
      workspaceIds: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {},
    },
  }
}

async function readWorkspaceDocument(filePath: string): Promise<WorkspaceUnitDocument | null> {
  try {
    const raw = await readFile(filePath, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return null
    const globalObj = isRecord(parsed.global) ? parsed.global : {}
    const tablesObj = isRecord(parsed.tables) ? parsed.tables : {}
    const workspacesMap = isRecord(tablesObj.workspaces)
      ? (tablesObj.workspaces as Record<string, WorkspaceRecord>)
      : {}
    const workspaceIds = Array.isArray(globalObj.workspaceIds)
      ? globalObj.workspaceIds.filter((id): id is string => typeof id === "string")
      : Object.keys(workspacesMap)

    return {
      unit: isRecord(parsed.unit) && typeof parsed.unit.name === "string" && typeof parsed.unit.version === "number"
        ? { name: parsed.unit.name, version: parsed.unit.version }
        : { name: WORKSPACE_UNIT_NAME, version: WORKSPACE_UNIT_VERSION },
      global: {
        ...globalObj,
        initialized: typeof globalObj.initialized === "boolean" ? globalObj.initialized : true,
        workspaceIds,
        archivedSessionIds: Array.isArray(globalObj.archivedSessionIds)
          ? globalObj.archivedSessionIds.filter((id): id is string => typeof id === "string")
          : [],
        pinnedSessionIds: Array.isArray(globalObj.pinnedSessionIds)
          ? globalObj.pinnedSessionIds.filter((id): id is string => typeof id === "string")
          : [],
      },
      tables: {
        ...(tablesObj as Record<string, Record<string, unknown>>),
        workspaces: { ...workspacesMap },
      },
    }
  } catch {
    return null
  }
}

async function writeWorkspaceDocumentAtomic(
  filePath: string,
  doc: WorkspaceUnitDocument,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8")
  await rename(tmpPath, filePath)
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await stat(dirPath)
    return st.isDirectory()
  } catch {
    return false
  }
}

/**
 * List all configured workspaces from `<DSH_HOME>/storages/workspace.json` in
 * `dsh` display order (`global.workspaceIds`).
 */
export async function listWorkspaces(options?: {
  dshHome?: string
  env?: NodeJS.ProcessEnv
}): Promise<WorkspaceInfo[]> {
  const filePath = resolveWorkspaceFilePath(options?.dshHome, options?.env)
  const doc = await readWorkspaceDocument(filePath)
  if (!doc) return []

  const seen = new Set<string>()
  const orderedIds: string[] = []
  for (const id of doc.global.workspaceIds) {
    if (!seen.has(id) && doc.tables.workspaces[id]) {
      seen.add(id)
      orderedIds.push(id)
    }
  }
  for (const id of Object.keys(doc.tables.workspaces)) {
    if (!seen.has(id)) {
      seen.add(id)
      orderedIds.push(id)
    }
  }

  const results: WorkspaceInfo[] = []
  for (const id of orderedIds) {
    const rec = doc.tables.workspaces[id]
    if (!rec || typeof rec.path !== "string") continue
    const exists = await isExistingDirectory(rec.path)
    results.push({
      id,
      title: typeof rec.title === "string" && rec.title ? rec.title : basename(rec.path) || rec.path,
      path: rec.path,
      sessionCount: Array.isArray(rec.sessionIds) ? rec.sessionIds.length : 0,
      exists,
      createdAt: typeof rec.createdAt === "string" ? rec.createdAt : "",
      updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
    })
  }
  return results
}

/**
 * Add a directory as a `dsh` workspace in `<DSH_HOME>/storages/workspace.json`.
 * Mirrors `@deepseek-ai/dsh-workspace`: validates existing directory, canonicalizes
 * via `realpath`, returns existing record unchanged if already registered, and
 * inserts new workspaces at the front of `global.workspaceIds`.
 */
export async function addWorkspace(
  dirPath: string,
  options?: { title?: string; dshHome?: string; env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<WorkspaceInfo> {
  const resolved = resolve(options?.cwd ?? process.cwd(), dirPath)
  if (!(await isExistingDirectory(resolved))) {
    throw new Error(`Directory does not exist: ${resolved}`)
  }
  const canonical = await realpath(resolved)

  const filePath = resolveWorkspaceFilePath(options?.dshHome, options?.env)
  const doc = (await readWorkspaceDocument(filePath)) ?? emptyWorkspaceDocument()

  for (const [id, rec] of Object.entries(doc.tables.workspaces)) {
    if (rec.path === canonical) {
      return {
        id,
        title: rec.title,
        path: rec.path,
        sessionCount: Array.isArray(rec.sessionIds) ? rec.sessionIds.length : 0,
        exists: true,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      }
    }
  }

  const id = `ws_${randomUUID().replaceAll("-", "").slice(0, 12)}`
  const now = new Date().toISOString()
  const title = options?.title?.trim() || basename(resolved) || canonical
  const record: WorkspaceRecord = {
    path: canonical,
    title,
    sessionIds: [],
    createdAt: now,
    updatedAt: now,
  }

  doc.unit = { name: WORKSPACE_UNIT_NAME, version: WORKSPACE_UNIT_VERSION }
  doc.global.initialized = true
  doc.global.workspaceIds = [id, ...doc.global.workspaceIds.filter((existing) => existing !== id)]
  doc.tables.workspaces[id] = record

  await writeWorkspaceDocumentAtomic(filePath, doc)

  return {
    id,
    title,
    path: canonical,
    sessionCount: 0,
    exists: true,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Remove a workspace registration from `<DSH_HOME>/storages/workspace.json`
 * (by id, title, or path). Never deletes files, folders, or sessions on disk.
 */
export async function removeWorkspace(
  target: string,
  options?: { dshHome?: string; env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<WorkspaceInfo> {
  const filePath = resolveWorkspaceFilePath(options?.dshHome, options?.env)
  const doc = await readWorkspaceDocument(filePath)
  if (!doc) {
    throw new Error(`Workspace "${target}" not found`)
  }

  const trimmed = target.trim()
  const lower = trimmed.toLowerCase()
  const resolvedTarget = resolve(options?.cwd ?? process.cwd(), trimmed)
  let canonicalTarget = resolvedTarget
  try {
    canonicalTarget = await realpath(resolvedTarget)
  } catch {
    // Directory may no longer exist on disk; still allow removing by path.
  }

  let matchedId: string | undefined
  for (const [id, rec] of Object.entries(doc.tables.workspaces)) {
    if (
      id === trimmed ||
      rec.title.toLowerCase() === lower ||
      rec.path === trimmed ||
      rec.path === resolvedTarget ||
      rec.path === canonicalTarget
    ) {
      matchedId = id
      break
    }
  }

  if (!matchedId) {
    throw new Error(`Workspace "${target}" not found`)
  }

  const removed = doc.tables.workspaces[matchedId]!
  delete doc.tables.workspaces[matchedId]
  doc.global.workspaceIds = doc.global.workspaceIds.filter((id) => id !== matchedId)

  await writeWorkspaceDocumentAtomic(filePath, doc)

  return {
    id: matchedId,
    title: removed.title,
    path: removed.path,
    sessionCount: Array.isArray(removed.sessionIds) ? removed.sessionIds.length : 0,
    exists: await isExistingDirectory(removed.path),
    createdAt: removed.createdAt,
    updatedAt: removed.updatedAt,
  }
}

/**
 * Resolve a workspace name, id, or directory path to an absolute directory path.
 */
export async function resolveWorkspaceTarget(
  target: string,
  options?: { dshHome?: string; env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<{ path: string; title?: string }> {
  const trimmed = target.trim()
  const lower = trimmed.toLowerCase()
  const workspaces = await listWorkspaces({ dshHome: options?.dshHome, env: options?.env })
  const byMeta = workspaces.find(
    (w) => w.id === trimmed || w.title.toLowerCase() === lower || w.path === trimmed,
  )
  if (byMeta) {
    return { path: byMeta.path, title: byMeta.title }
  }
  const resolved = resolve(options?.cwd ?? process.cwd(), trimmed)
  return { path: resolved }
}
