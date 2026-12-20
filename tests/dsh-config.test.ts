import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listConfiguredMcpServers, listInstalledPlugins } from "../src/config/index.ts"

describe("dsh-config reader ($DSH_HOME)", () => {
  it("returns empty arrays gracefully when $DSH_HOME does not exist", async () => {
    const missing = join(tmpdir(), `dsh-tui-missing-${Date.now()}`)
    assert.deepEqual(await listInstalledPlugins({ dshHome: missing }), [])
    assert.deepEqual(await listConfiguredMcpServers({ dshHome: missing }), [])
  })

  it("reads installed plugins and MCP servers from profiles and cordis.patch.yml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-tui-cfg-"))
    try {
      const sdkDir = join(dir, "profiles", "sdk")
      await mkdir(sdkDir, { recursive: true })
      await writeFile(
        join(sdkDir, "package.json"),
        JSON.stringify({
          name: "sdk-profile",
          dependencies: {
            "@acme/dsh-plugin-git": "^1.2.0",
            "@acme/dsh-plugin-disabled": "^0.5.0",
          },
          dsh: {
            profile: {
              bundles: ["@acme/dsh-plugin-git"],
            },
          },
        }),
      )
      await writeFile(
        join(sdkDir, "cordis.patch.yml"),
        [
          "- id: mcp-manager",
          "  name: '@deepseek-ai/dsh-mcp-manager'",
          "  config:",
          "    servers:",
          "      github:",
          "        transport: stdio",
          "        command: npx",
          "        args: ['-y', '@modelcontextprotocol/server-github']",
          "      internal:",
          "        transport: streamable-http",
          "        url: https://mcp.example.com/mcp",
          "        enabled: false",
        ].join("\n"),
      )

      const plugins = await listInstalledPlugins({ dshHome: dir, profile: "sdk" })
      const git = plugins.find((p) => p.name === "@acme/dsh-plugin-git")
      const dis = plugins.find((p) => p.name === "@acme/dsh-plugin-disabled")
      assert.ok(git)
      assert.equal(git.enabled, true)
      assert.equal(git.version, "^1.2.0")
      assert.ok(dis)
      assert.equal(dis.enabled, false)

      const servers = await listConfiguredMcpServers({ dshHome: dir, profile: "sdk" })
      assert.equal(servers.length, 2)
      const gh = servers.find((s) => s.name === "github")
      const internal = servers.find((s) => s.name === "internal")
      assert.ok(gh)
      assert.equal(gh.transport, "stdio")
      assert.equal(gh.enabled, true)
      assert.match(gh.target, /npx -y @modelcontextprotocol\/server-github/)
      assert.ok(internal)
      assert.equal(internal.transport, "streamable-http")
      assert.equal(internal.enabled, false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
