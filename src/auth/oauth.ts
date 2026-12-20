import { spawn } from "node:child_process"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { arch, platform, release } from "node:os"
import {
  DEFAULT_PLATFORM_ORIGIN,
  getOrCreateDeviceId,
  saveAccountGrant,
} from "./credentials.ts"

export interface PkcePair {
  readonly verifier: string
  readonly challenge: string
  readonly state: string
}

/** Generate RFC 7636 S256 PKCE verifier, challenge, and anti-CSRF state. */
export function generatePkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url")
  const state = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  return { verifier, challenge, state }
}

/** Validate a DeepSeek platform browser URL without allowing arbitrary redirects. */
export function validatePlatformBrowserUrl(
  rawUrl: string,
  origin: string,
  expectedPath: string,
): string {
  const parsed = new URL(rawUrl)
  if (
    parsed.origin !== origin ||
    parsed.pathname !== expectedPath ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error(`Rejected unexpected platform browser URL for ${expectedPath}`)
  }
  return parsed.href
}

/** Best-effort open URL in the user's default browser (non-fatal if headless/SSH). */
export function openInBrowser(url: string): boolean {
  try {
    const os = platform()
    const [cmd, args] =
      os === "darwin"
        ? ["open", [url]]
        : os === "win32"
          ? ["cmd", ["/c", "start", "", url]]
          : ["xdg-open", [url]]
    const child = spawn(cmd, args, { stdio: "ignore", detached: true })
    child.on("error", () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

export interface DeepSeekOAuthOptions {
  /** Platform origin (defaults to `https://platform.deepseek.com`). */
  platformOrigin?: string
  /** Optional DSH_HOME override for saving credentials. */
  dshHome?: string
  /** Optional AbortSignal to cancel the sign-in flow. */
  signal?: AbortSignal
  /** Called as soon as the authorize URL is ready to open/display. */
  onAuthorizeUrl?: (url: string) => void
  /** Override browser opener (set to `() => false` in tests). */
  openBrowser?: (url: string) => boolean
  /** Injectable fetch for tests. */
  fetchFn?: typeof fetch
  /** Maximum time to wait for browser sign-in (ms, default 5 minutes). */
  timeoutMs?: number
}

async function postPlatform(
  origin: string,
  method: string,
  body: unknown,
  signal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<Record<string, unknown>> {
  const res = await fetchFn(`${origin}/auth-api/v0/dsh/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    throw new Error(`DeepSeek auth ${method} failed with HTTP ${res.status}`)
  }
  const envelope = (await res.json()) as {
    code?: unknown
    data?: { biz_code?: unknown; biz_data?: unknown }
  }
  if (
    envelope?.code !== 0 ||
    envelope?.data?.biz_code !== 0 ||
    typeof envelope.data.biz_data !== "object" ||
    envelope.data.biz_data === null
  ) {
    throw new Error(`DeepSeek auth ${method} returned an invalid response envelope`)
  }
  return envelope.data.biz_data as Record<string, unknown>
}

/**
 * Run the DeepSeek Harness PKCE browser sign-in flow (matches `dsh`'s
 * `@deepseek-ai/dsh-deepseek-account` wire protocol verbatim) and save the
 * resulting grant to `~/.dsh/.credentials.yaml` (`0600`).
 */
export async function runDeepSeekAccountLogin(
  options: DeepSeekOAuthOptions = {},
): Promise<{ credentialsPath: string }> {
  const origin = (options.platformOrigin ?? DEFAULT_PLATFORM_ORIGIN).replace(/\/+$/, "")
  const fetchFn = options.fetchFn ?? fetch
  const opener = options.openBrowser ?? openInBrowser
  const timeoutMs = options.timeoutMs ?? 5 * 60_000

  const pkce = generatePkcePair()
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(new Error("Sign-in timed out")), timeoutMs)
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal

  let callbackRes: ServerResponse | undefined
  let resolveCode!: (code: string) => void
  let rejectCode!: (err: Error) => void
  const codePromise = new Promise<string>((res, rej) => {
    resolveCode = res
    rejectCode = rej
  })
  void codePromise.catch(() => {})

  const server = createServer((req, res) => {
    const addr = server.address() as AddressInfo | null
    const base = `http://127.0.0.1:${addr?.port ?? 0}`
    let parsed: URL
    try {
      parsed = new URL(req.url ?? "/", base)
    } catch {
      res.writeHead(400, { "cache-control": "no-store" }).end()
      return
    }
    if (req.method !== "GET" || parsed.pathname !== "/oauth/callback") {
      res.writeHead(404, { "cache-control": "no-store" }).end()
      return
    }
    const receivedCode = parsed.searchParams.get("code") ?? ""
    const receivedState = parsed.searchParams.get("state") ?? ""
    const validState =
      Buffer.byteLength(receivedState) === Buffer.byteLength(pkce.state) &&
      timingSafeEqual(Buffer.from(receivedState), Buffer.from(pkce.state))
    if (
      !validState ||
      !receivedCode ||
      parsed.searchParams.getAll("state").length !== 1 ||
      parsed.searchParams.getAll("code").length !== 1
    ) {
      res.writeHead(400, { "cache-control": "no-store" }).end("Invalid OAuth callback parameters")
      return
    }
    if (callbackRes) {
      res.writeHead(410, { "cache-control": "no-store" }).end()
      return
    }
    callbackRes = res
    resolveCode(receivedCode)
  })

  const onAbort = (): void => {
    rejectCode(
      signal.reason instanceof Error
        ? signal.reason
        : new Error("Sign-in cancelled"),
    )
  }
  signal.addEventListener("abort", onAbort, { once: true })

  try {
    await new Promise<void>((res, rej) => {
      server.once("error", rej)
      server.listen(0, "127.0.0.1", () => res())
    })
    const port = (server.address() as AddressInfo).port
    const redirectUri = `http://127.0.0.1:${port}/oauth/callback`

    const initData = await postPlatform(
      origin,
      "auth_init",
      {
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: pkce.state,
        redirect_uri: redirectUri,
        locale: "en_US",
        login_source: "web",
      },
      signal,
      fetchFn,
    )

    if (typeof initData.authorize_url !== "string") {
      throw new Error("DeepSeek auth_init returned no authorize_url")
    }
    const authorizeUrl = validatePlatformBrowserUrl(initData.authorize_url, origin, "/dsh/authorize")
    options.onAuthorizeUrl?.(authorizeUrl)
    opener(authorizeUrl)

    const authCode = await codePromise
    signal.throwIfAborted()

    const deviceId = await getOrCreateDeviceId({ dshHome: options.dshHome })
    const exchangeData = await postPlatform(
      origin,
      "auth_exchange",
      {
        code: authCode,
        code_verifier: pkce.verifier,
        redirect_uri: redirectUri,
        device_id: deviceId,
        device_model: `${platform()}-${arch()}`,
        os_version: release(),
      },
      signal,
      fetchFn,
    )

    if (typeof exchangeData.token !== "string" || typeof exchangeData.authorized_url !== "string") {
      throw new Error("DeepSeek auth_exchange returned invalid credentials")
    }

    const completionUrl = validatePlatformBrowserUrl(
      exchangeData.authorized_url,
      origin,
      "/dsh/authorized",
    )
    const credentialsPath = await saveAccountGrant(exchangeData.token, {
      issuer: origin,
      dshHome: options.dshHome,
    })

    callbackRes?.writeHead(302, { location: completionUrl, "cache-control": "no-store" }).end()
    return { credentialsPath }
  } catch (error) {
    if (callbackRes && !callbackRes.writableEnded) {
      callbackRes
        .writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
        .end("<!doctype html><meta charset=utf-8><p>Sign-in cancelled or failed. You may close this tab.</p>")
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
    await new Promise<void>((r) => server.close(() => r()))
  }
}
