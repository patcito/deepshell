import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Document, isMap, isSeq, parse as parseYaml, parseDocument, type YAMLSeq } from "yaml"
import { resolveDshHome } from "../auth/credentials.ts"

export interface InstalledPluginInfo {
  readonly name: string
  readonly id?: string
  readonly version?: string
  readonly enabled: boolean
  readonly source: string
  readonly filePath?: string
  readonly kind: "bundle" | "patch"
}

export interface ConfiguredMcpServerInfo {
  readonly name: string
  readonly transport: string
  readonly target: string
  readonly enabled: boolean
  readonly source: string
  readonly filePath?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, "utf8")
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

async function readYamlSafe(filePath: string): Promise<unknown> {
  try {
    const raw = await readFile(filePath, "utf8")
    return parseYaml(raw)
  } catch {
    return null
  }
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tmpPath, content, "utf8")
  await rename(tmpPath, filePath)
}

function collectPatchRows(doc: unknown): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  if (Array.isArray(doc)) {
    for (const item of doc) {
      if (!isRecord(item)) continue
      if (Array.isArray(item.insert)) {
        for (const sub of item.insert) {
          if (isRecord(sub)) rows.push(sub)
        }
      } else {
        rows.push(item)
      }
    }
  } else if (isRecord(doc)) {
    if (Array.isArray(doc.plugins)) {
      for (const item of doc.plugins) {
        if (isRecord(item)) rows.push(item)
      }
    }
  }
  return rows
}

/** Defense-in-depth check ensuring a profile name cannot traverse directories. */
export function isSafeProfileName(name: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(name) && name !== "." && name !== ".." && !name.includes("..")
}

function candidateProfileDirs(dshHome: string, profile?: string): Array<{ label: string; dir: string }> {
  const seen = new Set<string>()
  const names = [profile ?? "sdk", "web", "sdk", "desktop"]
  const result: Array<{ label: string; dir: string }> = []
  for (const name of names) {
    if (!name || !isSafeProfileName(name) || seen.has(name)) continue
    seen.add(name)
    result.push({ label: `profile:${name}`, dir: join(dshHome, "profiles", name) })
  }
  return result
}

/**
 * Read installed plugins and bundles from `$DSH_HOME` (`~/.dsh`) with zero
 * network or LLM calls. Missing files are handled gracefully.
 */
export async function listInstalledPlugins(options?: {
  dshHome?: string
  profile?: string
  env?: NodeJS.ProcessEnv
}): Promise<InstalledPluginInfo[]> {
  const dshHome = resolveDshHome(options?.dshHome, options?.env)
  const plugins = new Map<string, InstalledPluginInfo>()
  const disabledOverrides = new Map<string, boolean>()

  const patchFiles: Array<{ label: string; path: string }> = [
    ...candidateProfileDirs(dshHome, options?.profile).map((p) => ({
      label: p.label,
      path: join(p.dir, "cordis.patch.yml"),
    })),
    { label: "home", path: join(dshHome, "cordis.patch.yml") },
  ]

  // 1. Read profile package.json dependencies & dsh.profile.bundles
  for (const prof of candidateProfileDirs(dshHome, options?.profile)) {
    const pkgPath = join(prof.dir, "package.json")
    const pkg = await readJsonSafe(pkgPath)
    if (!pkg) continue
    const deps = isRecord(pkg.dependencies) ? pkg.dependencies : {}
    const dshMeta = isRecord(pkg.dsh) && isRecord(pkg.dsh.profile) ? pkg.dsh.profile : null
    const hasExplicitBundles = Array.isArray(dshMeta?.bundles)
    const enabledBundles = new Set<string>(
      hasExplicitBundles
        ? (dshMeta!.bundles as unknown[]).filter((b): b is string => typeof b === "string")
        : [],
    )
    for (const [name, version] of Object.entries(deps)) {
      if (plugins.has(name)) continue
      const enabled = hasExplicitBundles ? enabledBundles.has(name) : true
      plugins.set(name, {
        name,
        ...(typeof version === "string" ? { version } : {}),
        enabled,
        source: prof.label,
        filePath: pkgPath,
        kind: "bundle",
      })
    }
    for (const bundle of enabledBundles) {
      if (!plugins.has(bundle)) {
        plugins.set(bundle, {
          name: bundle,
          enabled: true,
          source: prof.label,
          filePath: pkgPath,
          kind: "bundle",
        })
      }
    }
  }

  // 2. Read cordis.patch.yml overrides & inserted plugin rows
  for (const pf of patchFiles) {
    const doc = await readYamlSafe(pf.path)
    if (!doc) continue
    for (const row of collectPatchRows(doc)) {
      const id = typeof row.id === "string" ? row.id : undefined
      const name = typeof row.name === "string" ? row.name : id
      if (!name) continue
      if (typeof row.disabled === "boolean") {
        disabledOverrides.set(name, row.disabled)
        if (id) disabledOverrides.set(id, row.disabled)
      }
      if (typeof row.name === "string" && !plugins.has(row.name)) {
        plugins.set(row.name, {
          name: row.name,
          ...(id ? { id } : {}),
          enabled: row.disabled !== true,
          source: pf.label,
          filePath: pf.path,
          kind: "patch",
        })
      }
    }
  }

  // Apply disabled overrides
  return [...plugins.values()].map((plugin) => {
    const disabled = disabledOverrides.get(plugin.name) ?? (plugin.id ? disabledOverrides.get(plugin.id) : undefined)
    return disabled === undefined ? plugin : { ...plugin, enabled: !disabled }
  })
}

/**
 * Toggle a plugin or bundle's enabled state in `$DSH_HOME` (`~/.dsh`).
 * - Bundle entries in `profiles/<profile>/package.json`: updates `dsh.profile.bundles` atomically.
 * - Patch entries in `cordis.patch.yml`: updates `disabled` in place (preserving comments/keys via `yaml` Document API) or appends an override atomically.
 */
export async function togglePluginEnabled(
  pluginName: string,
  options?: { dshHome?: string; profile?: string; env?: NodeJS.ProcessEnv },
): Promise<{ enabled: boolean; filePath: string }> {
  const dshHome = resolveDshHome(options?.dshHome, options?.env)
  const list = await listInstalledPlugins(options)
  const target = list.find((p) => p.name === pluginName)
  const nextEnabled = target ? !target.enabled : false

  // Case 1: Profile bundle declared in package.json
  if (target?.kind === "bundle" && target.filePath?.endsWith("package.json")) {
    const pkg = (await readJsonSafe(target.filePath)) ?? {}
    const dshObj = isRecord(pkg.dsh) ? { ...pkg.dsh } : {}
    const profileObj = isRecord(dshObj.profile) ? { ...dshObj.profile } : {}
    const deps = isRecord(pkg.dependencies) ? Object.keys(pkg.dependencies) : []
    const currentBundles = Array.isArray(profileObj.bundles)
      ? profileObj.bundles.filter((b): b is string => typeof b === "string")
      : [...deps]

    const nextBundles = nextEnabled
      ? currentBundles.includes(pluginName)
        ? currentBundles
        : [...currentBundles, pluginName]
      : currentBundles.filter((b) => b !== pluginName)

    profileObj.bundles = nextBundles
    dshObj.profile = profileObj
    const updated = { ...pkg, dsh: dshObj }
    await writeTextAtomic(target.filePath, `${JSON.stringify(updated, null, 2)}\n`)
    return { enabled: nextEnabled, filePath: target.filePath }
  }

  // Case 2: Cordis patch row in cordis.patch.yml
  const safeProfile = options?.profile && isSafeProfileName(options.profile) ? options.profile : "sdk"
  const patchPath =
    target?.filePath?.endsWith(".yml") || target?.filePath?.endsWith(".yaml")
      ? target.filePath
      : join(dshHome, "profiles", safeProfile, "cordis.patch.yml")

  let doc: Document
  try {
    const raw = await readFile(patchPath, "utf8")
    doc = parseDocument(raw)
  } catch {
    doc = new Document([])
  }

  if (!isSeq(doc.contents)) {
    doc = new Document([])
  }

  let matched = false
  if (isSeq(doc.contents)) {
    const updateSeq = (seq: typeof doc.contents): void => {
      for (const item of seq.items) {
        if (!isMap(item)) continue
        const insertNode = item.get("insert", true)
        if (isSeq(insertNode)) {
          updateSeq(insertNode)
          continue
        }
        const rowName = item.get("name")
        const rowId = item.get("id")
        if (rowName === pluginName || rowId === pluginName || (target?.id && rowId === target.id)) {
          item.set("disabled", !nextEnabled)
          matched = true
        }
      }
    }
    updateSeq(doc.contents)
    if (!matched) {
      doc.contents.add(
        doc.createNode({
          id: target?.id ?? pluginName,
          name: pluginName,
          disabled: !nextEnabled,
        }),
      )
    }
  }

  await writeTextAtomic(patchPath, doc.toString())
  return { enabled: nextEnabled, filePath: patchPath }
}

/**
 * Read configured MCP servers from `$DSH_HOME` (`~/.dsh`) with zero network or
 * LLM calls. Inspects profile & home `cordis.patch.yml` (`mcp-manager` / `mcp`
 * `config.servers`), plus optional `mcp.yaml` / `settings.yaml`.
 */
export async function listConfiguredMcpServers(options?: {
  dshHome?: string
  profile?: string
  env?: NodeJS.ProcessEnv
}): Promise<ConfiguredMcpServerInfo[]> {
  const dshHome = resolveDshHome(options?.dshHome, options?.env)
  const servers = new Map<string, ConfiguredMcpServerInfo>()

  const addServersMap = (map: unknown, source: string, filePath: string): void => {
    if (!isRecord(map)) return
    for (const [name, entry] of Object.entries(map)) {
      if (!isRecord(entry)) continue
      const transport =
        typeof entry.transport === "string"
          ? entry.transport
          : typeof entry.url === "string"
            ? "streamable-http"
            : "stdio"
      const target =
        typeof entry.url === "string"
          ? entry.url
          : typeof entry.command === "string"
            ? [
                entry.command,
                ...(Array.isArray(entry.args)
                  ? entry.args.filter((a): a is string => typeof a === "string")
                  : []),
              ].join(" ")
            : "(configured)"
      const enabled = entry.enabled !== false && entry.disabled !== true
      servers.set(name, { name, transport, target, enabled, source, filePath })
    }
  }

  const patchFiles: Array<{ label: string; path: string }> = [
    ...candidateProfileDirs(dshHome, options?.profile).map((p) => ({
      label: p.label,
      path: join(p.dir, "cordis.patch.yml"),
    })),
    { label: "home", path: join(dshHome, "cordis.patch.yml") },
  ]

  for (const pf of patchFiles) {
    const doc = await readYamlSafe(pf.path)
    if (!doc) continue
    for (const row of collectPatchRows(doc)) {
      const id = typeof row.id === "string" ? row.id : ""
      const name = typeof row.name === "string" ? row.name : ""
      if (
        id === "mcp" ||
        id === "mcp-manager" ||
        name === "@deepseek-ai/dsh-mcp-manager"
      ) {
        if (isRecord(row.config)) {
          addServersMap(row.config.servers, pf.label, pf.path)
        }
      }
    }
  }

  // Also check legacy/standalone mcp.yaml or settings.yaml if present
  for (const extra of ["mcp.yaml", "settings.yaml"]) {
    const filePath = join(dshHome, extra)
    const doc = await readYamlSafe(filePath)
    if (!isRecord(doc)) continue
    if (isRecord(doc.servers)) addServersMap(doc.servers, extra, filePath)
    if (isRecord(doc.mcp) && isRecord(doc.mcp.servers)) addServersMap(doc.mcp.servers, extra, filePath)
    if (isRecord(doc["mcp-manager"]) && isRecord(doc["mcp-manager"].servers)) {
      addServersMap(doc["mcp-manager"].servers, extra, filePath)
    }
  }

  return [...servers.values()]
}

/**
 * Toggle an MCP server's `enabled` state in its owning YAML file (`cordis.patch.yml`,
 * `mcp.yaml`, or `settings.yaml`) using `yaml`'s Document API to preserve comments
 * and unrelated keys, writing atomically via temp + rename.
 */
export async function toggleMcpEnabled(
  serverName: string,
  options?: { dshHome?: string; profile?: string; env?: NodeJS.ProcessEnv },
): Promise<{ enabled: boolean; filePath: string }> {
  const list = await listConfiguredMcpServers(options)
  const target = list.find((s) => s.name === serverName)
  if (!target?.filePath) {
    throw new Error(`MCP server "${serverName}" not found in $DSH_HOME`)
  }
  const nextEnabled = !target.enabled
  const raw = await readFile(target.filePath, "utf8")
  const doc = parseDocument(raw)

  let updated = false
  if (isSeq(doc.contents)) {
    const visitSeq = (seq: YAMLSeq<unknown>): void => {
      for (const item of seq.items) {
        if (!isMap(item)) continue
        const insertNode = item.get("insert", true)
        if (isSeq(insertNode)) {
          visitSeq(insertNode)
          continue
        }
        const id: unknown = item.get("id")
        const name: unknown = item.get("name")
        if (id === "mcp" || id === "mcp-manager" || name === "@deepseek-ai/dsh-mcp-manager") {
          const serverNode = item.getIn(["config", "servers", serverName], true)
          if (isMap(serverNode)) {
            serverNode.set("enabled", nextEnabled)
            if (serverNode.has("disabled")) serverNode.delete("disabled")
            updated = true
          }
        }
      }
    }
    visitSeq(doc.contents)
  } else if (isMap(doc.contents)) {
    for (const path of [
      ["servers", serverName],
      ["mcp", "servers", serverName],
      ["mcp-manager", "servers", serverName],
    ]) {
      const serverNode = doc.getIn(path, true)
      if (isMap(serverNode)) {
        serverNode.set("enabled", nextEnabled)
        if (serverNode.has("disabled")) serverNode.delete("disabled")
        updated = true
        break
      }
    }
  }

  if (!updated) {
    throw new Error(`Could not locate MCP server "${serverName}" in ${target.filePath}`)
  }

  await writeTextAtomic(target.filePath, doc.toString())
  return { enabled: nextEnabled, filePath: target.filePath }
}
