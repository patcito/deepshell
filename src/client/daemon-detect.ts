export const DEFAULT_DSH_WEB_URL = "http://127.0.0.1:3080"

export type DaemonDetectionResult =
  | {
      readonly detected: false
    }
  | {
      readonly detected: true
      readonly kind: "dsh-web" | "http-jsonrpc"
      readonly url: string
      readonly hostPort: string
    }

export interface DetectRunningDshOptions {
  /** URL to probe (defaults to `http://127.0.0.1:3080`). */
  url?: string
  /** Probe timeout in milliseconds (defaults to 250ms). */
  timeoutMs?: number
}

function hostPortOf(urlStr: string): string {
  try {
    const u = new URL(urlStr)
    return u.port ? `${u.hostname}:${u.port}` : u.hostname
  } catch {
    return urlStr
  }
}

/**
 * Probe whether a `dsh` daemon is already listening at `url` (default `http://127.0.0.1:3080`).
 *
 * - A `dsh --profile web` server listens on `127.0.0.1:3080` by default and serves the
 *   authenticated Web UI / Typert `/api/remote.mux` (returning 200/303/401 on `GET /`).
 * - An HTTP JSON-RPC bridge responds with `{ "protocol": "dsh-jsonrpc" }` on `GET /health`
 *   (or `X-DSH-Protocol: jsonrpc` header).
 */
export async function detectRunningDsh(
  options: DetectRunningDshOptions = {},
): Promise<DaemonDetectionResult> {
  const baseUrl = (options.url ?? DEFAULT_DSH_WEB_URL).replace(/\/+$/, "")
  const timeoutMs = options.timeoutMs ?? 250
  const hostPort = hostPortOf(baseUrl)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${baseUrl}/`, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    })

    const protoHeader = res.headers.get("x-dsh-protocol")?.toLowerCase()
    if (protoHeader === "jsonrpc") {
      return { detected: true, kind: "http-jsonrpc", url: baseUrl, hostPort }
    }

    const contentType = res.headers.get("content-type")?.toLowerCase() ?? ""
    if (contentType.includes("application/json")) {
      try {
        const body = (await res.json()) as Record<string, unknown>
        if (body && body.protocol === "dsh-jsonrpc") {
          return { detected: true, kind: "http-jsonrpc", url: baseUrl, hostPort }
        }
      } catch {
        // ignore JSON parse errors on root probe
      }
    }

    // dsh --profile web responds with 200 (SPA/sign-in), 303 (cookie redirect), or 401/403
    if (res.status === 200 || res.status === 303 || res.status === 401 || res.status === 403) {
      return { detected: true, kind: "dsh-web", url: baseUrl, hostPort }
    }

    return { detected: false }
  } catch {
    return { detected: false }
  } finally {
    clearTimeout(timer)
  }
}
