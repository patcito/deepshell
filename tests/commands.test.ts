import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  filterSlashCommands,
  formatHelpMarkdown,
  parseLocalSlashCommand,
  SLASH_COMMANDS,
} from "../src/state/index.ts"

describe("slash command catalog & filtering", () => {
  it("returns all commands when draft is '/' and filters by prefix/substring", () => {
    assert.equal(filterSlashCommands("/").length, SLASH_COMMANDS.length)
    assert.deepEqual(
      filterSlashCommands("/mo").map((c) => c.name),
      ["/mode", "/model"],
    )
    assert.deepEqual(
      filterSlashCommands("/log").map((c) => c.name),
      ["/login"],
    )
    assert.deepEqual(
      filterSlashCommands("/btw").map((c) => c.name),
      ["/btw"],
    )
  })

  it("returns empty for non-slash text or once whitespace is typed", () => {
    assert.deepEqual(filterSlashCommands("hello"), [])
    assert.deepEqual(filterSlashCommands(""), [])
    assert.deepEqual(filterSlashCommands("/btw what port?"), [])
    assert.deepEqual(filterSlashCommands("/mode read-only"), [])
  })

  it("generates /help markdown containing every command in SLASH_COMMANDS", () => {
    const md = formatHelpMarkdown()
    for (const cmd of SLASH_COMMANDS) {
      assert.ok(md.includes(cmd.name), `HELP_TEXT should include ${cmd.name}`)
    }
  })

  it("intercepts every local TUI command (case-insensitive, with trailing spaces) so none can leak to dsh", () => {
    const localCommands = SLASH_COMMANDS.filter((c) => c.category === "tui")
    assert.ok(localCommands.length >= 15)
    for (const cmd of localCommands) {
      assert.notEqual(
        parseLocalSlashCommand(cmd.name),
        null,
        `bare ${cmd.name} must be parsed locally`,
      )
      assert.notEqual(
        parseLocalSlashCommand(`  ${cmd.name.toUpperCase()}   `),
        null,
        `uppercase/padded ${cmd.name} must be parsed locally`,
      )
    }
    // Also verify /permission bare & list are intercepted locally
    assert.deepEqual(parseLocalSlashCommand("/permission"), { kind: "permission" })
    assert.deepEqual(parseLocalSlashCommand("  /PERMISSION   "), { kind: "permission" })
  })
})
