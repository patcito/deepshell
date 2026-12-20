import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  createOscStatusEmitter,
  formatKittyOsc99,
  formatOsc0Title,
  formatOsc7501,
  formatOsc9Progress,
  sanitizeOscMessage,
} from "../src/ui/osc7501.ts"

function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64")
}

function parseOsc7501(frame: string): Record<string, string> {
  assert.ok(frame.startsWith("\x1b]7501;"), `Expected OSC 7501 prefix, got: ${JSON.stringify(frame)}`)
  assert.ok(frame.endsWith("\x1b\\"), `Expected ST terminator, got: ${JSON.stringify(frame)}`)
  const body = frame.slice("\x1b]7501;".length, -"\x1b\\".length)
  const fields: Record<string, string> = {}
  for (const part of body.split(":")) {
    const eq = part.indexOf("=")
    assert.ok(eq > 0, `Expected key=value in ${JSON.stringify(part)}`)
    fields[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return fields
}

describe("Terminal status signals (OSC 7501, Kitty OSC 99, OSC 9;4, OSC 0)", () => {
  it("formats colon-separated OSC 7501 frames with Base64 title/msg and ST terminator", () => {
    assert.equal(formatOsc7501({ state: "idle" }), "\x1b]7501;state=idle:app=dsh-tui\x1b\\")
    assert.equal(formatOsc7501({ state: "clear" }), "\x1b]7501;state=clear\x1b\\")

    const working = formatOsc7501({ state: "working", msg: "Fix auth bug" })
    assert.equal(
      working,
      `\x1b]7501;state=working:app=dsh-tui:msg=${b64("Fix auth bug")}\x1b\\`,
    )
    const parsedWorking = parseOsc7501(working)
    assert.equal(parsedWorking.state, "working")
    assert.equal(parsedWorking.app, "dsh-tui")
    assert.equal(Buffer.from(parsedWorking.msg!, "base64").toString("utf8"), "Fix auth bug")

    const blockedPerm = formatOsc7501({
      state: "blocked",
      kind: "permission",
      msg: "approve shell_exec: npm test",
    })
    assert.equal(
      blockedPerm,
      `\x1b]7501;state=blocked:kind=permission:app=dsh-tui:msg=${b64("approve shell_exec: npm test")}\x1b\\`,
    )
    const parsedBlocked = parseOsc7501(blockedPerm)
    assert.equal(parsedBlocked.kind, "permission")
    assert.equal(
      Buffer.from(parsedBlocked.msg!, "base64").toString("utf8"),
      "approve shell_exec: npm test",
    )

    const withTitleAndProgress = formatOsc7501({
      state: "working",
      progress: 42,
      title: "Build & Test",
      msg: "Running suite",
    })
    const parsedRich = parseOsc7501(withTitleAndProgress)
    assert.equal(parsedRich.progress, "42")
    assert.equal(Buffer.from(parsedRich.title!, "base64").toString("utf8"), "Build & Test")
    assert.equal(Buffer.from(parsedRich.msg!, "base64").toString("utf8"), "Running suite")

    const done = formatOsc7501({ state: "done", msg: "All 55 tests passed" })
    assert.equal(
      done,
      `\x1b]7501;state=done:app=dsh-tui:msg=${b64("All 55 tests passed")}\x1b\\`,
    )

    const err = formatOsc7501({ state: "error", msg: "Request timed out" })
    assert.equal(
      err,
      `\x1b]7501;state=error:app=dsh-tui:msg=${b64("Request timed out")}\x1b\\`,
    )
  })

  it("formats Kitty OSC 99 two-chunk notifications, OSC 9;4 progress, and OSC 0 title", () => {
    const n = formatKittyOsc99({
      id: "dsh-1",
      title: "dsh-tui: approval required",
      body: "approve shell_exec: git status",
      urgency: 2,
      when: "unfocused",
    })
    assert.equal(
      n,
      "\x1b]99;i=dsh-1:d=0:p=title:o=unfocused:u=2;dsh-tui: approval required\x1b\\" +
        "\x1b]99;i=dsh-1:d=1:p=body:o=unfocused:u=2;approve shell_exec: git status\x1b\\",
    )

    assert.equal(formatOsc9Progress("indeterminate"), "\x1b]9;4;3;0\x07")
    assert.equal(formatOsc9Progress("clear"), "\x1b]9;4;0;0\x07")
    assert.equal(formatOsc9Progress("error"), "\x1b]9;4;2;100\x07")
    assert.equal(formatOsc9Progress("pause"), "\x1b]9;4;4;0\x07")
    assert.equal(formatOsc0Title("dsh-tui — working"), "\x1b]0;dsh-tui — working\x07")
  })

  it("sanitizes control chars and newlines, and caps long messages", () => {
    assert.equal(
      sanitizeOscMessage("line1\nline2:\x1b[31mred\x07"),
      "line1 line2: [31mred",
    )
    const longMsg = "a".repeat(250)
    const sanitized = sanitizeOscMessage(longMsg)
    assert.equal(sanitized.length, 200)
    assert.ok(sanitized.endsWith("…"))
  })

  it("emits coordinated OSC 7501 + OSC 9;4 + OSC 0 + Kitty OSC 99, clear(), and respects enabled flag", () => {
    const written: string[] = []
    const disabled = createOscStatusEmitter({ enabled: false, write: (s) => written.push(s) })
    disabled.emit({ state: "working", msg: "ignored" })
    assert.equal(written.length, 0)

    const enabled = createOscStatusEmitter({ enabled: true, write: (s) => written.push(s) })
    enabled.emit({ state: "working", msg: "running tests" })
    assert.ok(
      written.includes(
        `\x1b]7501;state=working:app=dsh-tui:msg=${b64("running tests")}\x1b\\`,
      ),
    )
    assert.ok(written.includes("\x1b]9;4;3;0\x07"))
    assert.ok(written.includes("\x1b]0;dsh-tui — running tests\x07"))

    written.length = 0
    enabled.emit({ state: "blocked", kind: "permission", msg: "approve shell_exec" })
    assert.ok(
      written.includes(
        `\x1b]7501;state=blocked:kind=permission:app=dsh-tui:msg=${b64("approve shell_exec")}\x1b\\`,
      ),
    )
    assert.ok(written.includes("\x1b]9;4;4;0\x07"))
    assert.ok(written.some((s) => s.includes("\x1b]99;") && s.includes("u=2")))

    written.length = 0
    enabled.emit({ state: "done", msg: "All green" })
    assert.ok(
      written.includes(
        `\x1b]7501;state=done:app=dsh-tui:msg=${b64("All green")}\x1b\\`,
      ),
    )
    assert.ok(written.includes("\x1b]9;4;0;0\x07"))
    assert.ok(written.some((s) => s.includes("\x1b]99;") && s.includes("u=1")))

    written.length = 0
    enabled.clear()
    assert.deepEqual(written, ["\x1b]7501;state=clear\x1b\\", "\x1b]9;4;0;0\x07"])
  })
})
