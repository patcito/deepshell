import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  clearAccountGrant,
  generatePkcePair,
  inspectAuthStatus,
  maskSecret,
  normalizeApiKey,
  runDeepSeekAccountLogin,
  saveAccountGrant,
  saveApiKey,
  validatePlatformBrowserUrl,
} from "../src/auth/index.ts"

describe("auth credentials & PKCE OAuth", () => {
  it("generates valid RFC 7636 S256 PKCE pairs and validates platform URLs", () => {
    const pkce = generatePkcePair()
    assert.ok(pkce.verifier.length >= 43)
    assert.ok(pkce.state.length >= 43)
    const expected = createHash("sha256").update(pkce.verifier).digest("base64url")
    assert.equal(pkce.challenge, expected)

    assert.equal(
      validatePlatformBrowserUrl(
        "https://platform.deepseek.com/dsh/authorize?id=123",
        "https://platform.deepseek.com",
        "/dsh/authorize",
      ),
      "https://platform.deepseek.com/dsh/authorize?id=123",
    )
    assert.throws(
      () =>
        validatePlatformBrowserUrl(
          "https://evil.example/dsh/authorize",
          "https://platform.deepseek.com",
          "/dsh/authorize",
        ),
      /Rejected unexpected platform browser URL/,
    )
    assert.throws(
      () =>
        validatePlatformBrowserUrl(
          "https://platform.deepseek.com/other",
          "https://platform.deepseek.com",
          "/dsh/authorize",
        ),
      /Rejected unexpected platform browser URL/,
    )
  })

  it("validates and masks API keys without exposing secrets", () => {
    assert.equal(normalizeApiKey("  sk-test-123  "), "sk-test-123")
    assert.throws(() => normalizeApiKey("   "), /cannot be empty/)
    assert.throws(() => normalizeApiKey("sk-bad\nkey"), /invalid characters/)
    assert.equal(maskSecret("sk-secret"), "*********")
  })

  it("saves API keys and account grants to .credentials.yaml with 0600 permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-tui-auth-"))
    try {
      const before = await inspectAuthStatus({ dshHome: dir, env: {} })
      assert.equal(before.accountSignedIn, false)
      assert.equal(before.apiKeyConfigured, false)
      assert.equal(before.apiKeySource, "none")

      const keyPath = await saveApiKey("sk-demo-key-999", { dshHome: dir, env: {} })
      const keyStat = await stat(keyPath)
      assert.equal(keyStat.mode & 0o777, 0o600)

      await saveAccountGrant("acct_tok_abc123", { dshHome: dir, env: {} })
      const after = await inspectAuthStatus({ dshHome: dir, env: {} })
      assert.equal(after.accountSignedIn, true)
      assert.equal(after.apiKeyConfigured, true)
      assert.equal(after.apiKeySource, "credentials")

      const yamlText = await readFile(keyPath, "utf8")
      assert.match(yamlText, /DEEPSEEK_API_KEY/)
      assert.match(yamlText, /deepseek-account-platform\/default/)

      await clearAccountGrant({ dshHome: dir, env: {} })
      const afterSignOut = await inspectAuthStatus({ dshHome: dir, env: {} })
      assert.equal(afterSignOut.accountSignedIn, false)
      assert.equal(afterSignOut.apiKeyConfigured, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("completes the full mocked PKCE OAuth callback flow and stores the grant", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-tui-oauth-"))
    try {
      let capturedRedirectUri = ""
      let capturedState = ""
      let capturedChallenge = ""
      let seenAuthorizeUrl = ""

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        if (url.endsWith("/auth-api/v0/dsh/auth_init")) {
          capturedRedirectUri = String(body.redirect_uri)
          capturedState = String(body.state)
          capturedChallenge = String(body.code_challenge)
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                biz_code: 0,
                biz_data: {
                  authorize_url: "https://platform.deepseek.com/dsh/authorize?auth_id=a1",
                  authorize_id: "a1",
                  expires_in: 300,
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        if (url.endsWith("/auth-api/v0/dsh/auth_exchange")) {
          const verifier = String(body.code_verifier)
          const computed = createHash("sha256").update(verifier).digest("base64url")
          assert.equal(computed, capturedChallenge)
          assert.equal(body.code, "auth-code-777")
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                biz_code: 0,
                biz_data: {
                  token: "oauth_grant_token_xyz",
                  authorized_url: "https://platform.deepseek.com/dsh/authorized",
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        throw new Error(`Unexpected fetch URL: ${url}`)
      }

      const result = await runDeepSeekAccountLogin({
        dshHome: dir,
        fetchFn: mockFetch,
        openBrowser: () => true,
        onAuthorizeUrl: (url) => {
          seenAuthorizeUrl = url
          // Simulate browser returning to the localhost callback server
          void fetch(
            `${capturedRedirectUri}?code=auth-code-777&state=${encodeURIComponent(capturedState)}`,
            { redirect: "manual" },
          )
        },
      })

      assert.equal(seenAuthorizeUrl, "https://platform.deepseek.com/dsh/authorize?auth_id=a1")
      const status = await inspectAuthStatus({ dshHome: dir, env: {} })
      assert.equal(status.accountSignedIn, true)
      const fileStat = await stat(result.credentialsPath)
      assert.equal(fileStat.mode & 0o777, 0o600)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
