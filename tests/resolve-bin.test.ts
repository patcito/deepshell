import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { resolveDshBinary } from "../src/client/index.ts"

describe("resolveDshBinary", () => {
  const home = "/home/tester"

  it("prefers explicit --bin when not the default 'dsh' sentinel", () => {
    const resolved = resolveDshBinary({
      explicitBin: "/custom/path/to/dsh",
      env: { DSH_BIN: "/env/dsh", PATH: "/usr/bin" },
      homeDir: home,
      isExecutable: () => true,
    })
    assert.equal(resolved, "/custom/path/to/dsh")
  })

  it("uses DSH_BIN env var when --bin is unset or default 'dsh'", () => {
    const resolved = resolveDshBinary({
      explicitBin: "dsh",
      env: { DSH_BIN: "/env/custom/dsh", PATH: "/usr/bin" },
      homeDir: home,
      isExecutable: () => false,
    })
    assert.equal(resolved, "/env/custom/dsh")
  })

  it("resolves dsh from PATH before checking standard local install paths", () => {
    const resolved = resolveDshBinary({
      env: { PATH: "/bin:/opt/tools/bin" },
      homeDir: home,
      isExecutable: (p) =>
        p === "/opt/tools/bin/dsh" ||
        p === "/home/tester/.local/share/dsh/node_modules/.bin/dsh",
    })
    assert.equal(resolved, "/opt/tools/bin/dsh")
  })

  it("falls back to ~/.local/share/dsh/node_modules/.bin/dsh when not on PATH", () => {
    const expected = "/home/tester/.local/share/dsh/node_modules/.bin/dsh"
    const resolved = resolveDshBinary({
      env: { PATH: "/usr/bin:/bin" },
      homeDir: home,
      isExecutable: (p) => p === expected,
    })
    assert.equal(resolved, expected)
  })

  it("checks ~/.local/bin/dsh and /usr/local/bin/dsh in order", () => {
    const localBin = "/home/tester/.local/bin/dsh"
    assert.equal(
      resolveDshBinary({
        env: { PATH: "" },
        homeDir: home,
        isExecutable: (p) => p === localBin || p === "/usr/local/bin/dsh",
      }),
      localBin,
    )

    assert.equal(
      resolveDshBinary({
        env: { PATH: "" },
        homeDir: home,
        isExecutable: (p) => p === "/usr/local/bin/dsh",
      }),
      "/usr/local/bin/dsh",
    )
  })

  it("falls back to 'dsh' when no executable is found anywhere", () => {
    const resolved = resolveDshBinary({
      env: { PATH: "/usr/bin:/bin" },
      homeDir: home,
      isExecutable: () => false,
    })
    assert.equal(resolved, "dsh")
  })
})
