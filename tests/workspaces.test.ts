import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  addWorkspace,
  listWorkspaces,
  removeWorkspace,
  resolveWorkspaceFilePath,
  resolveWorkspaceTarget,
} from "../src/config/index.ts"
import { parseCliArgs } from "../src/index.ts"

describe("dsh workspaces (<DSH_HOME>/storages/workspace.json)", () => {
  it("returns empty array when workspace.json does not exist", async () => {
    const missing = join(tmpdir(), `dsh-ws-missing-${Date.now()}`)
    assert.deepEqual(await listWorkspaces({ dshHome: missing }), [])
  })

  it("adds, lists, deduplicates, resolves, and removes workspaces while preserving unrelated fields", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-ws-test-"))
    const dshHome = join(root, "home")
    const projA = join(root, "alpha")
    const projB = join(root, "beta")
    await mkdir(projA, { recursive: true })
    await mkdir(projB, { recursive: true })
    await mkdir(join(dshHome, "storages"), { recursive: true })

    // Seed existing workspace.json with extra global/tables fields that must survive writes
    const wsFile = resolveWorkspaceFilePath(dshHome)
    await writeFile(
      wsFile,
      JSON.stringify({
        unit: { name: "workspace", version: 2 },
        global: {
          initialized: true,
          workspaceIds: [],
          archivedSessionIds: ["sess-arch-1"],
          pinnedSessionIds: ["sess-pin-1"],
        },
        tables: {
          workspaces: {},
          extraTable: { keep: true },
        },
      }),
    )

    try {
      const a = await addWorkspace(projA, { title: "Alpha App", dshHome })
      const b = await addWorkspace(projB, { dshHome })
      assert.equal(a.title, "Alpha App")
      assert.equal(b.title, "beta")

      // Duplicate add returns existing record unchanged
      const aAgain = await addWorkspace(projA, { title: "Different", dshHome })
      assert.equal(aAgain.id, a.id)
      assert.equal(aAgain.title, "Alpha App")

      // Newest-first order: beta, then Alpha App
      const list = await listWorkspaces({ dshHome })
      assert.deepEqual(
        list.map((w) => w.title),
        ["beta", "Alpha App"],
      )
      assert.equal(list[0]?.exists, true)

      // Resolve by title or path
      const resolvedByTitle = await resolveWorkspaceTarget("alpha app", { dshHome })
      assert.equal(resolvedByTitle.path, await realpath(projA))
      assert.equal(resolvedByTitle.title, "Alpha App")

      // Remove by title does not delete folder on disk
      const removed = await removeWorkspace("Alpha App", { dshHome })
      assert.equal(removed.id, a.id)
      assert.equal((await stat(projA)).isDirectory(), true)
      assert.deepEqual(
        (await listWorkspaces({ dshHome })).map((w) => w.title),
        ["beta"],
      )

      // Unrelated fields preserved
      const rawDoc = JSON.parse(await readFile(wsFile, "utf8")) as {
        global: { archivedSessionIds: string[]; pinnedSessionIds: string[] }
        tables: { extraTable: { keep: boolean } }
      }
      assert.deepEqual(rawDoc.global.archivedSessionIds, ["sess-arch-1"])
      assert.deepEqual(rawDoc.global.pinnedSessionIds, ["sess-pin-1"])
      assert.deepEqual(rawDoc.tables.extraTable, { keep: true })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("parses --workspace CLI option", () => {
    const opts = parseCliArgs(["--workspace", "Alpha App"], "/work", {})
    assert.equal(opts.workspace, "Alpha App")
  })
})
