/**
 * Structured terminal status & notification signals for modern terminals
 * (Ghostty, Kitty, WezTerm, etc.):
 *
 * - **OSC 7501**: Structured agent state (`idle`, `working`, `blocked`, `done`, `error`, `clear`)
 *   Wire format:
 *     `\x1b]7501;state=<state>[:id=<id>][:kind=<kind>][:progress=<0..100>][:app=<app>][:title=<base64>][:msg=<base64>]\x1b\\`
 * - **OSC 99**: Kitty desktop notifications (`title` + `body` chunks, `o=unfocused`, `u=1|2`)
 * - **OSC 9;4**: Progress indicator (`0` clear, `2` error, `3` indeterminate, `4` paused)
 * - **OSC 0**: Window title (`dsh-tui — <status>`)
 */

export type AgentOscState = "idle" | "working" | "blocked" | "done" | "error" | "clear"

export interface AgentOscPayload {
  app?: string
  state: AgentOscState
  id?: string
  kind?: "permission" | "question"
  progress?: number
  title?: string
  msg?: string
}

export interface KittyNotificationPayload {
  id: string
  title: string
  body: string
  urgency?: 0 | 1 | 2
  when?: "unfocused" | "invisible" | "always"
}

const MAX_MSG_CHARS = 200
const MAX_BODY_CHARS = 500

/** Sanitize text for single-line OSC payloads (strips control chars). */
export function sanitizeOscMessage(raw: string, maxChars = MAX_MSG_CHARS): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars - 1)}…`
}

/**
 * Format an OSC 7501 structured agent status frame.
 *
 * Uses colon-separated key=value fields after `7501;`, Base64-encoded `title`
 * and `msg` values, and ST (`\x1b\\`) terminator.
 */
export function formatOsc7501(payload: AgentOscPayload): string {
  if (payload.state === "clear") {
    return "\x1b]7501;state=clear\x1b\\"
  }
  const parts: string[] = [`state=${payload.state}`]
  if (payload.id) {
    const safeId = payload.id.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64)
    if (safeId) parts.push(`id=${safeId}`)
  }
  if (payload.kind) {
    parts.push(`kind=${payload.kind}`)
  }
  if (payload.progress !== undefined && Number.isFinite(payload.progress)) {
    const clamped = Math.max(0, Math.min(100, Math.round(payload.progress)))
    parts.push(`progress=${clamped}`)
  }
  parts.push(`app=${payload.app ?? "dsh-tui"}`)
  if (payload.title) {
    const safeTitle = sanitizeOscMessage(payload.title, MAX_MSG_CHARS)
    if (safeTitle) {
      parts.push(`title=${Buffer.from(safeTitle, "utf8").toString("base64")}`)
    }
  }
  if (payload.msg) {
    const safeMsg = sanitizeOscMessage(payload.msg, MAX_MSG_CHARS)
    if (safeMsg) {
      parts.push(`msg=${Buffer.from(safeMsg, "utf8").toString("base64")}`)
    }
  }
  return `\x1b]7501;${parts.join(":")}\x1b\\`
}

/** Format a two-chunk Kitty OSC 99 notification (title + body). */
export function formatKittyOsc99(payload: KittyNotificationPayload): string {
  const id = payload.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "dsh"
  const urgency = payload.urgency ?? 1
  const whenPart = payload.when && payload.when !== "always" ? `:o=${payload.when}` : ""
  const title = sanitizeOscMessage(payload.title, MAX_MSG_CHARS).replace(/;/g, ",")
  const body = sanitizeOscMessage(payload.body, MAX_BODY_CHARS).replace(/;/g, ",")
  const titleChunk = `\x1b]99;i=${id}:d=0:p=title${whenPart}:u=${urgency};${title}\x1b\\`
  const bodyChunk = `\x1b]99;i=${id}:d=1:p=body${whenPart}:u=${urgency};${body}\x1b\\`
  return `${titleChunk}${bodyChunk}`
}

/** Format an OSC 9;4 terminal progress indicator frame. */
export function formatOsc9Progress(state: "clear" | "error" | "indeterminate" | "pause"): string {
  switch (state) {
    case "clear":
      return "\x1b]9;4;0;0\x07"
    case "error":
      return "\x1b]9;4;2;100\x07"
    case "indeterminate":
      return "\x1b]9;4;3;0\x07"
    case "pause":
      return "\x1b]9;4;4;0\x07"
  }
}

/** Format an OSC 0 window title frame. */
export function formatOsc0Title(title: string): string {
  return `\x1b]0;${sanitizeOscMessage(title, MAX_MSG_CHARS).replace(/;/g, ",")}\x07`
}

export interface OscStatusEmitter {
  emit(payload: AgentOscPayload): void
  clear(): void
}

export function createOscStatusEmitter(options?: {
  app?: string
  write?: (sequence: string) => void
  enabled?: boolean
}): OscStatusEmitter {
  const app = options?.app ?? "dsh-tui"
  const enabled = options?.enabled ?? Boolean(process.stdout.isTTY)
  const write = options?.write ?? ((seq: string) => {
    if (process.stdout.writable && !process.stdout.destroyed) {
      try {
        process.stdout.write(seq)
      } catch {
        // Ignore broken pipe / closed stdout during abrupt terminal teardown
      }
    }
  })
  let notifSeq = 0

  const emit = (payload: AgentOscPayload): void => {
    if (!enabled) return

    // 1. Structured OSC 7501 status
    write(formatOsc7501({ ...payload, app }))

    // 2. OSC 9;4 progress + OSC 0 window title + Kitty OSC 99 notifications
    switch (payload.state) {
      case "working": {
        write(formatOsc9Progress("indeterminate"))
        const label = payload.msg ? `${app} — ${payload.msg}` : app
        write(formatOsc0Title(label))
        break
      }
      case "blocked": {
        write(formatOsc9Progress("pause"))
        const title =
          payload.kind === "permission"
            ? `${app}: approval required`
            : `${app}: input required`
        write(formatOsc0Title(title))
        write(
          formatKittyOsc99({
            id: `dsh-${++notifSeq}`,
            title,
            body: payload.msg ?? "Waiting for your response",
            urgency: 2,
            when: "unfocused",
          }),
        )
        break
      }
      case "done": {
        write(formatOsc9Progress("clear"))
        write(formatOsc0Title(app))
        write(
          formatKittyOsc99({
            id: `dsh-${++notifSeq}`,
            title: `${app}: turn finished`,
            body: payload.msg ?? "Completed",
            urgency: 1,
            when: "unfocused",
          }),
        )
        break
      }
      case "error": {
        write(formatOsc9Progress("error"))
        write(formatOsc0Title(`${app} — error`))
        write(
          formatKittyOsc99({
            id: `dsh-${++notifSeq}`,
            title: `${app}: error`,
            body: payload.msg ?? "Turn failed",
            urgency: 2,
            when: "unfocused",
          }),
        )
        break
      }
      case "idle": {
        write(formatOsc9Progress("clear"))
        write(formatOsc0Title(app))
        break
      }
      case "clear": {
        write(formatOsc9Progress("clear"))
        break
      }
    }
  }

  return {
    emit,
    clear(): void {
      emit({ state: "clear" })
    },
  }
}
