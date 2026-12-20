import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Document, isMap, parseDocument } from "yaml"

export const CREDENTIALS_FILENAME = ".credentials.yaml"
export const ACCOUNT_GRANT_RECORD_KEY = "deepseek-account-platform/default"
export const ACCOUNT_DEVICE_RECORD_KEY = "deepseek-account-platform/device"
export const API_KEY_REF = "DEEPSEEK_API_KEY"
export const DEFAULT_PLATFORM_ORIGIN = "https://platform.deepseek.com"

export interface AuthStatus {
  readonly credentialsPath: string
  readonly accountSignedIn: boolean
  readonly apiKeyConfigured: boolean
  readonly apiKeySource: "credentials" | "env" | "none"
}

export function resolveDshHome(dshHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = dshHome?.trim() || env.DSH_HOME?.trim()
  return resolve(explicit || join(homedir(), ".dsh"))
}

export function resolveCredentialsPath(dshHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(dshHome, env), CREDENTIALS_FILENAME)
}

/** Validate and trim an API key (printable ASCII HTTP header characters only). */
export function normalizeApiKey(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error("API key cannot be empty")
  }
  if (!/^[\x21-\x7e]+$/.test(trimmed)) {
    throw new Error("API key contains invalid characters")
  }
  return trimmed
}

/** Mask an API key for display (never reveals secret characters). */
export function maskSecret(value: string): string {
  return "*".repeat(value.length)
}

async function loadYamlDocument(filePath: string): Promise<Document> {
  try {
    const raw = await readFile(filePath, "utf8")
    const doc = parseDocument(raw)
    if (doc.errors.length > 0) {
      throw new Error(`Invalid YAML in ${filePath}: ${doc.errors[0]?.message ?? "parse error"}`)
    }
    if (!isMap(doc.contents)) {
      return new Document({ version: 1 })
    }
    return doc
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return new Document({ version: 1 })
    }
    throw error
  }
}

async function saveYamlDocumentAtomic(filePath: string, doc: Document): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  const content = doc.toString()
  await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 })
  await chmod(tmpPath, 0o600)
  await rename(tmpPath, filePath)
}

export async function inspectAuthStatus(options?: {
  dshHome?: string
  env?: NodeJS.ProcessEnv
}): Promise<AuthStatus> {
  const env = options?.env ?? process.env
  const credentialsPath = resolveCredentialsPath(options?.dshHome, env)

  let accountSignedIn = false
  let fileHasApiKey = false

  try {
    const raw = await readFile(credentialsPath, "utf8")
    const doc = parseDocument(raw)
    const obj = doc.toJSON() as Record<string, unknown> | null
    if (obj && typeof obj === "object") {
      const refs = obj.refs as Record<string, unknown> | undefined
      if (refs && typeof refs[API_KEY_REF] === "string" && refs[API_KEY_REF].trim().length > 0) {
        fileHasApiKey = true
      }
      const records = obj.records as Record<string, unknown> | undefined
      const grantRec = records?.[ACCOUNT_GRANT_RECORD_KEY] as Record<string, unknown> | undefined
      const payload = grantRec?.payload as Record<string, unknown> | undefined
      if (
        grantRec?.kind === "grant" &&
        payload &&
        typeof payload.token === "string" &&
        payload.token.length > 0
      ) {
        accountSignedIn = true
      }
    }
  } catch {
    // Missing or unreadable file treated as not configured.
  }

  const envHasApiKey = Boolean(env[API_KEY_REF]?.trim())
  const apiKeySource = fileHasApiKey ? "credentials" : envHasApiKey ? "env" : "none"

  return {
    credentialsPath,
    accountSignedIn,
    apiKeyConfigured: fileHasApiKey || envHasApiKey,
    apiKeySource,
  }
}

export async function saveApiKey(
  rawKey: string,
  options?: { dshHome?: string; env?: NodeJS.ProcessEnv },
): Promise<string> {
  const key = normalizeApiKey(rawKey)
  const filePath = resolveCredentialsPath(options?.dshHome, options?.env)
  const doc = await loadYamlDocument(filePath)
  if (!doc.has("version")) {
    doc.set("version", 1)
  }
  doc.setIn(["refs", API_KEY_REF], key)
  await saveYamlDocumentAtomic(filePath, doc)
  return filePath
}

export async function getOrCreateDeviceId(options?: {
  dshHome?: string
  env?: NodeJS.ProcessEnv
}): Promise<string> {
  const filePath = resolveCredentialsPath(options?.dshHome, options?.env)
  const doc = await loadYamlDocument(filePath)
  const existing = doc.getIn(["records", ACCOUNT_DEVICE_RECORD_KEY, "payload", "id"])
  if (typeof existing === "string" && existing.length > 0) {
    return existing
  }
  const id = randomUUID()
  if (!doc.has("version")) {
    doc.set("version", 1)
  }
  doc.setIn(["records", ACCOUNT_DEVICE_RECORD_KEY], {
    kind: "grant",
    payload: { id },
  })
  await saveYamlDocumentAtomic(filePath, doc)
  return id
}

export async function saveAccountGrant(
  token: string,
  options?: { issuer?: string; dshHome?: string; env?: NodeJS.ProcessEnv },
): Promise<string> {
  if (!token || !/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("Invalid account token format")
  }
  const issuer = options?.issuer ?? DEFAULT_PLATFORM_ORIGIN
  const filePath = resolveCredentialsPath(options?.dshHome, options?.env)
  const doc = await loadYamlDocument(filePath)
  if (!doc.has("version")) {
    doc.set("version", 1)
  }
  doc.setIn(["records", ACCOUNT_GRANT_RECORD_KEY], {
    kind: "grant",
    payload: {
      version: 1,
      token,
      issuer,
    },
  })
  await saveYamlDocumentAtomic(filePath, doc)
  return filePath
}

export async function clearAccountGrant(options?: {
  dshHome?: string
  env?: NodeJS.ProcessEnv
}): Promise<void> {
  const filePath = resolveCredentialsPath(options?.dshHome, options?.env)
  try {
    const doc = await loadYamlDocument(filePath)
    doc.deleteIn(["records", ACCOUNT_GRANT_RECORD_KEY])
    await saveYamlDocumentAtomic(filePath, doc)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return
    throw error
  }
}
