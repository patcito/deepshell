import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zstdCompressSync } from "node:zlib"
import {
  formatSessionsTable,
  listPersistedSessions,
  pickLatestSession,
} from "../src/config/index.ts"
import { parseCliArgs } from "../src/index.ts"

describe("CLI session listing & resume flags", () => {
  it("parses sessions, ls, --list-sessions, --json, --continue, -c, --latest, resume, and resume <id>", () => {
    assert.equal(parseCliArgs(["sessions"], "/w", {}).listSessions, true)
    assert.equal(parseCliArgs(["ls", "--json"], "/w", {}).listSessions, true)
    assert.equal(parseCliArgs(["ls", "--json"], "/w", {}).json, true)
    assert.equal(parseCliArgs(["--list-sessions"], "/w", {}).listSessions, true)

    const c1 = parseCliArgs(["--continue"], "/w", {})
    assert.equal(c1.continueLatest, true)
    assert.equal(c1.resume, true)

    const c2 = parseCliArgs(["-c"], "/w", {})
    assert.equal(c2.continueLatest, true)
    assert.equal(c2.resume, true)

    const c3 = parseCliArgs(["--latest"], "/w", {})
    assert.equal(c3.continueLatest, true)
    assert.equal(c3.resume, true)

    const rLatest = parseCliArgs(["resume"], "/w", {})
    assert.equal(rLatest.continueLatest, true)
    assert.equal(rLatest.resume, true)
    assert.equal(rLatest.session, undefined)

    const rSpecific = parseCliArgs(["resume", "sess-abc"], "/w", {})
    assert.equal(rSpecific.continueLatest, false)
    assert.equal(rSpecific.resume, true)
    assert.equal(rSpecific.session, "sess-abc")
  })
})

describe("persisted dsh sessions reader (<DSH_HOME>/sessions/)", () => {
  it("reads raw .jsonl and zstd-compressed .jsonl.zstd sessions, skips subagents, sorts newest-first, and formats table", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-sess-"))
    try {
      const s1Dir = join(dir, "sessions", "--work-alpha--", "sess-old")
      const s2Dir = join(dir, "sessions", "--work-beta--", "sess-new")
      const subDir = join(dir, "sessions", "--work-beta--", "sess-sub")
      await mkdir(s1Dir, { recursive: true })
      await mkdir(s2Dir, { recursive: true })
      await mkdir(subDir, { recursive: true })

      const oldContent = [
        JSON.stringify({ version: 4, id: "sess-old", createdAt: 1_700_000_000_000, cwd: "/work/alpha" }),
        JSON.stringify({
          type: "user/message",
          seq: 0,
          time: 1_700_000_001_000,
          data: {
            id: "u1",
            role: "user",
            content: [{ type: "text", text: "<system-reminder>hidden</system-reminder>\nFix login flow" }],
            source: { kind: "sdk-user" },
          },
        }),
      ].join("\n") + "\n"
      await writeFile(join(s1Dir, "session.v4.jsonl"), oldContent, "utf8")

      const newContent = [
        JSON.stringify({ version: 4, id: "sess-new", createdAt: 1_700_000_010_000, cwd: "/work/beta" }),
        JSON.stringify({
          type: "session/title",
          seq: 1,
          time: 1_900_000_000_000,
          data: { title: "Implement OSC 7501" },
        }),
      ].join("\n") + "\n"
      await writeFile(join(s2Dir, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(newContent, "utf8")))

      const subContent = JSON.stringify({
        version: 4,
        id: "sess-sub",
        createdAt: 1_950_000_000_000,
        cwd: "/work/beta",
        origin: "subagent",
      }) + "\n"
      await writeFile(join(subDir, "session.v4.jsonl"), subContent, "utf8")

      const sessions = await listPersistedSessions({ dshHome: dir })
      assert.equal(sessions.length, 2)
      assert.equal(sessions[0]?.id, "sess-new")
      assert.equal(sessions[0]?.title, "Implement OSC 7501")
      assert.equal(sessions[1]?.id, "sess-old")
      assert.equal(sessions[1]?.preview, "Fix login flow")

      const latest = pickLatestSession(sessions)
      assert.equal(latest?.id, "sess-new")

      const table = formatSessionsTable(sessions, 1_900_000_060_000)
      assert.match(table, /SESSION ID/)
      assert.match(table, /sess-new/)
      assert.match(table, /Implement OSC 7501/)
      assert.match(table, /sess-old/)
      assert.match(table, /Fix login flow/)

      assert.equal(formatSessionsTable([]), "No sessions found.")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
