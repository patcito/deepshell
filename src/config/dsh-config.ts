import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { parse as parseYaml } from "yaml"
import { resolveDshHome } from "../auth/credentials.ts"

export interface InstalledPluginInfo {
  readonly name: string
  readonly version?: string
  readonly enabled: boolean
  readonly source: string
}

export interface ConfiguredMcpServerInfo {
  readonly name: string
  readonly transport: string
  readonly target: string
  readonly enabled: boolean
  readonly source: string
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

function candidateProfileDirs(dshHome: string, profile?: string): Array<{ label: string; dir: string }> {
  const seen = new Set<string>()
  const names = [profile ?? "sdk", "web", "sdk", "desktop"]
  const result: Array<{ label: string; dir: string }> = []
  for (const name of names) {
    if (!name || seen.has(name)) continue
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
    const pkg = await readJsonSafe(join(prof.dir, "package.json"))
    if (!pkg) continue
    const deps = isRecord(pkg.dependencies) ? pkg.dependencies : {}
    const dshMeta = isRecord(pkg.dsh) && isRecord(pkg.dsh.profile) ? pkg.dsh.profile : null
    const enabledBundles = new Set<string>(
      Array.isArray(dshMeta?.bundles)
        ? dshMeta.bundles.filter((b): b is string => typeof b === "string")
        : [],
    )
    for (const [name, version] of Object.entries(deps)) {
      if (plugins.has(name)) continue
      const enabled = enabledBundles.size === 0 ? true : enabledBundles.has(name)
      plugins.set(name, {
        name,
        ...(typeof version === "string" ? { version } : {}),
        enabled,
        source: prof.label,
      })
    }
    for (const bundle of enabledBundles) {
      if (!plugins.has(bundle)) {
        plugins.set(bundle, { name: bundle, enabled: true, source: prof.label })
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
          enabled: row.disabled !== true,
          source: pf.label,
        })
      }
    }
  }

  // Apply disabled overrides
  return [...plugins.values()].map((plugin) => {
    const disabled = disabledOverrides.get(plugin.name)
    return disabled === undefined ? plugin : { ...plugin, enabled: !disabled }
  })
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

  const addServersMap = (map: unknown, source: string): void => {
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
      servers.set(name, { name, transport, target, enabled, source })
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
          addServersMap(row.config.servers, pf.label)
        }
      }
    }
  }

  // Also check legacy/standalone mcp.yaml or settings.yaml if present
  for (const extra of ["mcp.yaml", "settings.yaml"]) {
    const doc = await readYamlSafe(join(dshHome, extra))
    if (!isRecord(doc)) continue
    if (isRecord(doc.servers)) addServersMap(doc.servers, extra)
    if (isRecord(doc.mcp) && isRecord(doc.mcp.servers)) addServersMap(doc.mcp.servers, extra)
    if (isRecord(doc["mcp-manager"]) && isRecord(doc["mcp-manager"].servers)) {
      addServersMap(doc["mcp-manager"].servers, extra)
    }
  }

  return [...servers.values()]
}
