import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { platform, tmpdir } from "node:os"
import { basename, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { SdkPromptContentBlock } from "../protocol/index.ts"

export type RasterMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif"

export type PendingAttachment =
  | {
      readonly id: string
      readonly kind: "image"
      readonly name: string
      readonly mimeType: RasterMimeType
      readonly sizeBytes: number
      readonly dataBase64: string
      readonly path?: string
    }
  | {
      readonly id: string
      readonly kind: "file"
      readonly name: string
      readonly mimeType: string
      readonly sizeBytes: number
      readonly path: string
    }

export type ClipboardReadResult =
  | { readonly kind: "attachments"; readonly attachments: readonly PendingAttachment[] }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "empty" }

const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024 // 20 MiB

const RASTER_MIMES = new Set<RasterMimeType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".csv": "text/csv",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
}

/** Extensions that are auto-attached when pasted as plain file paths. */
const AUTO_ATTACH_EXTENSIONS = new Set<string>([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
  ".mp3",
  ".wav",
  ".m4a",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".csv",
  ".zip",
  ".tar",
  ".gz",
])

export function inferMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return EXT_TO_MIME[ext] ?? "application/octet-stream"
}

export function isRasterMimeType(mime: string): mime is RasterMimeType {
  return RASTER_MIMES.has(mime as RasterMimeType)
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/**
 * Parse `text/uri-list` or `x-special/gnome-copied-files` payloads into local filesystem paths.
 */
export function parseUriList(raw: string): string[] {
  const paths: string[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#") || line === "copy" || line === "cut") continue
    if (line.startsWith("file://")) {
      try {
        paths.push(fileURLToPath(line))
      } catch {
        // ignore malformed file URI
      }
    }
  }
  return paths
}

function unquotePath(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  // Unescape shell-escaped spaces from drag-and-drop terminals (e.g. `/path/my\ file.png`)
  return trimmed.replace(/\\ /g, " ")
}

/**
 * Split a bracketed paste string into path tokens, respecting single quotes,
 * double quotes, and backslash-escaped spaces (as sent by drag-and-drop in
 * Ghostty, Kitty, and DEC mode 2004 terminals).
 */
export function splitPastedPathTokens(rawText: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === "\\") escaped = true
      else current += ch
      continue
    }
    if (ch === "\\") {
      escaped = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (escaped) current += "\\"
  if (current.length > 0) tokens.push(current)
  return tokens
}

/**
 * Detect whether pasted text is one or more `file://` URIs or existing local
 * media/document file paths (single-quoted, double-quoted, backslash-escaped,
 * space- or newline-separated).
 * Returns resolved paths iff EVERY token is a qualifying existing file;
 * otherwise returns `[]` so ordinary plain text pastes cleanly into the prompt.
 */
export async function detectPastedFilePaths(
  rawText: string,
  cwd = process.cwd(),
): Promise<string[]> {
  const trimmed = rawText.trim()
  if (!trimmed) return []

  const tokens = splitPastedPathTokens(trimmed)
  if (tokens.length === 0 || tokens.length > 16) return []

  const found: string[] = []
  for (const token of tokens) {
    if (token.startsWith("file://")) {
      try {
        const fp = fileURLToPath(token)
        const st = await stat(fp)
        if (!st.isFile()) return []
        found.push(fp)
        continue
      } catch {
        return []
      }
    }

    const looksLikePath =
      token.startsWith("/") ||
      token.startsWith("./") ||
      token.startsWith("../")
    if (!looksLikePath) return []
    const ext = extname(token).toLowerCase()
    if (!AUTO_ATTACH_EXTENSIONS.has(ext)) return []

    const abs = resolve(cwd, token)
    try {
      const st = await stat(abs)
      if (!st.isFile()) return []
      found.push(abs)
    } catch {
      return []
    }
  }
  return found
}

/**
 * Load a local file as a `PendingAttachment` (raster images are base64-encoded
 * for `dsh`'s native `SdkEncodedImageBlock`; PDFs, videos, docs, etc. stay as
 * path-referenced file attachments).
 */
export async function loadAttachmentFromPath(
  filePath: string,
  cwd = process.cwd(),
): Promise<PendingAttachment> {
  const abs = resolve(cwd, unquotePath(filePath))
  const st = await stat(abs)
  if (!st.isFile()) {
    throw new Error(`Not a file: ${abs}`)
  }
  const mimeType = inferMimeType(abs)
  const name = basename(abs)

  if (isRasterMimeType(mimeType) && st.size <= MAX_INLINE_IMAGE_BYTES) {
    const bytes = await readFile(abs)
    return {
      id: `att_${randomUUID().slice(0, 8)}`,
      kind: "image",
      name,
      mimeType,
      sizeBytes: bytes.byteLength,
      dataBase64: bytes.toString("base64"),
      path: abs,
    }
  }

  return {
    id: `att_${randomUUID().slice(0, 8)}`,
    kind: "file",
    name,
    mimeType,
    sizeBytes: st.size,
    path: abs,
  }
}

let clipboardImageSerial = 0

export function createImageAttachmentFromBytes(
  bytes: Buffer,
  mimeType: RasterMimeType,
  name?: string,
): PendingAttachment {
  const ext =
    mimeType === "image/jpeg"
      ? ".jpg"
      : mimeType === "image/webp"
        ? ".webp"
        : mimeType === "image/gif"
          ? ".gif"
          : ".png"
  return {
    id: `att_${randomUUID().slice(0, 8)}`,
    kind: "image",
    name: name ?? `clipboard-${++clipboardImageSerial}${ext}`,
    mimeType,
    sizeBytes: bytes.byteLength,
    dataBase64: bytes.toString("base64"),
  }
}

/**
 * Build `SdkPromptContentBlock[]` for `session/query` from prompt text + pending
 * attachments. Raster images are sent as native `SdkEncodedImageBlock`s; non-image
 * files (PDF, video, office docs, etc.) are included as structured file references
 * so `dsh`'s file/document/shell tools can inspect them directly.
 */
export function buildPromptContentBlocks(
  promptText: string,
  attachments: readonly PendingAttachment[],
): SdkPromptContentBlock[] {
  const blocks: SdkPromptContentBlock[] = []
  const fileNotes: string[] = []

  for (const att of attachments) {
    if (att.kind === "image") {
      blocks.push({
        type: "image",
        data: att.dataBase64,
        mimeType: att.mimeType,
        name: att.name,
      })
    } else {
      fileNotes.push(
        `[Attached file: "${att.name}" (${formatBytes(att.sizeBytes)}, ${att.mimeType}) at "${att.path}"]`,
      )
    }
  }

  const combinedText = [...fileNotes, promptText.trim()].filter(Boolean).join("\n")
  if (combinedText) {
    blocks.push({ type: "text", text: combinedText })
  }

  return blocks
}

function execFileBuffer(
  command: string,
  args: string[],
  timeoutMs = 2_000,
): Promise<Buffer | null> {
  return new Promise((resolveExec) => {
    execFile(
      command,
      args,
      { encoding: "buffer", maxBuffer: MAX_INLINE_IMAGE_BYTES + 1024 * 1024, timeout: timeoutMs },
      (err, stdout) => {
        if (err || !stdout) {
          resolveExec(null)
          return
        }
        resolveExec(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))
      },
    )
  })
}

async function readLinuxClipboard(
  tool: "wl-paste" | "xclip",
  cwd: string,
): Promise<ClipboardReadResult | null> {
  const listArgs =
    tool === "wl-paste"
      ? ["--list-types"]
      : ["-selection", "clipboard", "-t", "TARGETS", "-o"]
  const typesBuf = await execFileBuffer(tool, listArgs, 1_500)
  if (!typesBuf) return null

  const types = typesBuf
    .toString("utf8")
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)

  const readType = (mime: string): Promise<Buffer | null> =>
    execFileBuffer(
      tool,
      tool === "wl-paste"
        ? ["--no-newline", "--type", mime]
        : ["-selection", "clipboard", "-t", mime, "-o"],
    )

  // 1. Raster image in clipboard
  for (const mime of ["image/png", "image/jpeg", "image/webp", "image/gif"] as const) {
    if (types.includes(mime)) {
      const bytes = await readType(mime)
      if (bytes && bytes.byteLength > 0 && bytes.byteLength <= MAX_INLINE_IMAGE_BYTES) {
        return { kind: "attachments", attachments: [createImageAttachmentFromBytes(bytes, mime)] }
      }
    }
  }

  // 2. Copied files (text/uri-list or x-special/gnome-copied-files)
  for (const uriType of ["text/uri-list", "x-special/gnome-copied-files"]) {
    if (types.includes(uriType)) {
      const raw = await readType(uriType)
      if (raw) {
        const paths = parseUriList(raw.toString("utf8"))
        const attachments: PendingAttachment[] = []
        for (const p of paths) {
          try {
            attachments.push(await loadAttachmentFromPath(p, cwd))
          } catch {
            // skip missing/unreadable files
          }
        }
        if (attachments.length > 0) {
          return { kind: "attachments", attachments }
        }
      }
    }
  }

  // 3. Plain text (check if it's a local media/document file path first)
  const textMime = types.includes("text/plain;charset=utf-8")
    ? "text/plain;charset=utf-8"
    : types.includes("UTF8_STRING")
      ? "UTF8_STRING"
      : types.includes("text/plain")
        ? "text/plain"
        : null
  if (textMime) {
    const raw = await readType(textMime)
    if (raw) {
      const text = raw.toString("utf8")
      const filePaths = await detectPastedFilePaths(text, cwd)
      if (filePaths.length > 0) {
        const attachments: PendingAttachment[] = []
        for (const p of filePaths) {
          try {
            attachments.push(await loadAttachmentFromPath(p, cwd))
          } catch {
            // skip
          }
        }
        if (attachments.length > 0) {
          return { kind: "attachments", attachments }
        }
      }
      if (text.length > 0) return { kind: "text", text }
    }
  }

  return { kind: "empty" }
}

async function readMacClipboard(cwd: string): Promise<ClipboardReadResult> {
  // 1. Check if clipboard holds PNG image data via osascript -> temp file (0600)
  const tmpDir = await mkdtemp(join(tmpdir(), "dsh-tui-clip-"))
  const tmpImg = join(tmpDir, "clip.png")
  try {
    const script = [
      `set outFile to open for access POSIX file "${tmpImg}" with write permission`,
      "try",
      "  set imgData to the clipboard as «class PNGf»",
      "  write imgData to outFile",
      "  close access outFile",
      '  return "ok"',
      "on error",
      "  close access outFile",
      '  return "none"',
      "end try",
    ].join("\n")
    const out = await execFileBuffer("osascript", ["-e", script], 2_000)
    if (out && out.toString("utf8").trim() === "ok") {
      const bytes = await readFile(tmpImg)
      if (bytes.byteLength > 0 && bytes.byteLength <= MAX_INLINE_IMAGE_BYTES) {
        return {
          kind: "attachments",
          attachments: [createImageAttachmentFromBytes(bytes, "image/png")],
        }
      }
    }
  } catch {
    // No PNG in clipboard; fall through to pbpaste
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }

  // 2. Fallback to pbpaste text (checking for copied file paths)
  const textBuf = await execFileBuffer("pbpaste", [], 1_500)
  if (!textBuf) return { kind: "empty" }
  const text = textBuf.toString("utf8")
  if (!text) return { kind: "empty" }
  const filePaths = await detectPastedFilePaths(text, cwd)
  if (filePaths.length > 0) {
    const attachments: PendingAttachment[] = []
    for (const p of filePaths) {
      try {
        attachments.push(await loadAttachmentFromPath(p, cwd))
      } catch {
        // skip
      }
    }
    if (attachments.length > 0) {
      return { kind: "attachments", attachments }
    }
  }
  return { kind: "text", text }
}

/**
 * Cross-platform zero-dependency clipboard reader (Linux Wayland/X11 + macOS).
 * Uses `execFile` exclusively (never spawns a shell).
 */
export async function readSystemClipboard(cwd = process.cwd()): Promise<ClipboardReadResult> {
  const os = platform()
  if (os === "darwin") {
    return readMacClipboard(cwd)
  }
  if (os === "linux") {
    if (process.env.WAYLAND_DISPLAY) {
      const wayland = await readLinuxClipboard("wl-paste", cwd)
      if (wayland !== null) return wayland
    }
    const x11 = await readLinuxClipboard("xclip", cwd)
    if (x11 !== null) return x11
    const waylandFallback = await readLinuxClipboard("wl-paste", cwd)
    if (waylandFallback !== null) return waylandFallback
  }
  return { kind: "empty" }
}
