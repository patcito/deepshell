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

describe("Terminal status signals (OSC 7501, Kitty OSC 99, OSC 9;4, OSC 0)", () => {
  it("formats OSC 7501 frames for all agent states", () => {
    assert.equal(formatOsc7501({ state: "idle" }), "\x1b]7501;app=dsh-tui;state=idle\x07")
    assert.equal(
      formatOsc7501({ state: "working", msg: "Fix auth bug" }),
      "\x1b]7501;app=dsh-tui;state=working;msg=Fix auth bug\x07",
    )
    assert.equal(
      formatOsc7501({ state: "blocked", kind: "permission", msg: "approve shell_exec: npm test" }),
      "\x1b]7501;app=dsh-tui;state=blocked;kind=permission;msg=approve shell_exec: npm test\x07",
    )
    assert.equal(
      formatOsc7501({ state: "blocked", kind: "question", msg: "Choose a target" }),
      "\x1b]7501;app=dsh-tui;state=blocked;kind=question;msg=Choose a target\x07",
    )
    assert.equal(
      formatOsc7501({ state: "done", msg: "All 25 tests passed" }),
      "\x1b]7501;app=dsh-tui;state=done;msg=All 25 tests passed\x07",
    )
    assert.equal(
      formatOsc7501({ state: "error", msg: "Request timed out" }),
      "\x1b]7501;app=dsh-tui;state=error;msg=Request timed out\x07",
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

  it("sanitizes control chars, newlines, and semicolons, and caps long messages", () => {
    assert.equal(
      sanitizeOscMessage("line1\nline2;\x1b[31mred\x07"),
      "line1 line2, [31mred",
    )
    const longMsg = "a".repeat(250)
    const sanitized = sanitizeOscMessage(longMsg)
    assert.equal(sanitized.length, 200)
    assert.ok(sanitized.endsWith("…"))
  })

  it("emits coordinated OSC 7501 + OSC 9;4 + OSC 0 + Kitty OSC 99 and respects enabled flag", () => {
    const written: string[] = []
    const disabled = createOscStatusEmitter({ enabled: false, write: (s) => written.push(s) })
    disabled.emit({ state: "working", msg: "ignored" })
    assert.equal(written.length, 0)

    const enabled = createOscStatusEmitter({ enabled: true, write: (s) => written.push(s) })
    enabled.emit({ state: "working", msg: "running tests" })
    assert.ok(written.some((s) => s.includes("\x1b]7501;app=dsh-tui;state=working;msg=running tests\x07")))
    assert.ok(written.includes("\x1b]9;4;3;0\x07"))
    assert.ok(written.includes("\x1b]0;dsh-tui — running tests\x07"))

    written.length = 0
    enabled.emit({ state: "blocked", kind: "permission", msg: "approve shell_exec" })
    assert.ok(written.some((s) => s.includes("state=blocked;kind=permission")))
    assert.ok(written.includes("\x1b]9;4;4;0\x07"))
    assert.ok(written.some((s) => s.includes("\x1b]99;") && s.includes("u=2")))

    written.length = 0
    enabled.emit({ state: "done", msg: "All green" })
    assert.ok(written.some((s) => s.includes("state=done;msg=All green")))
    assert.ok(written.includes("\x1b]9;4;0;0\x07"))
    assert.ok(written.some((s) => s.includes("\x1b]99;") && s.includes("u=1")))
  })
})
