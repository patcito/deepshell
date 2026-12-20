import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  buildPromptContentBlocks,
  createImageAttachmentFromBytes,
  detectPastedFilePaths,
  inferMimeType,
  loadAttachmentFromPath,
  parseUriList,
  splitPastedPathTokens,
} from "../src/input/index.ts"

describe("clipboard & paste attachment handling", () => {
  it("infers MIME types for images, video, PDF, and documents", () => {
    assert.equal(inferMimeType("shot.png"), "image/png")
    assert.equal(inferMimeType("photo.JPEG"), "image/jpeg")
    assert.equal(inferMimeType("clip.mp4"), "video/mp4")
    assert.equal(inferMimeType("demo.mov"), "video/quicktime")
    assert.equal(inferMimeType("report.pdf"), "application/pdf")
    assert.equal(inferMimeType("sheet.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
  })

  it("parses text/uri-list and gnome-copied-files payloads", () => {
    const uriList = "copy\n# comment\nfile:///tmp/my%20photo.png\nfile:///tmp/report.pdf\n"
    assert.deepEqual(parseUriList(uriList), ["/tmp/my photo.png", "/tmp/report.pdf"])
  })

  it("splits quoted and backslash-escaped drag-and-drop path tokens", () => {
    assert.deepEqual(
      splitPastedPathTokens("'/tmp/my photo.png' \"/tmp/doc 2.pdf\" /tmp/clip\\ 3.mp4"),
      ["/tmp/my photo.png", "/tmp/doc 2.pdf", "/tmp/clip 3.mp4"],
    )
  })

  it("detects single & multi-file quoted/escaped/URI pastes while keeping plain text as text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-paste-"))
    const imgPath = join(dir, "my shot.png")
    const pdfPath = join(dir, "spec.pdf")
    const vidPath = join(dir, "demo.mp4")
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(pdfPath, Buffer.from("%PDF-1.4\n"))
    await writeFile(vidPath, Buffer.from("fake-mp4"))

    try {
      // Single-quoted path with space
      assert.deepEqual(await detectPastedFilePaths(`'${imgPath}'`), [imgPath])

      // Backslash-escaped path with space
      const escaped = imgPath.replace(/ /g, "\\ ")
      assert.deepEqual(await detectPastedFilePaths(escaped), [imgPath])

      // Multi-file space-separated drag-and-drop
      assert.deepEqual(
        await detectPastedFilePaths(`'${imgPath}' '${pdfPath}' '${vidPath}'`),
        [imgPath, pdfPath, vidPath],
      )

      // file:// URI
      assert.deepEqual(await detectPastedFilePaths(pathToFileURL(pdfPath).href), [pdfPath])

      // Plain text must NEVER be misclassified as files
      assert.deepEqual(await detectPastedFilePaths("hello world"), [])
      assert.deepEqual(await detectPastedFilePaths("Please review src/index.ts"), [])
      assert.deepEqual(await detectPastedFilePaths("/tmp/does-not-exist-999.png"), [])
      assert.deepEqual(await detectPastedFilePaths(`'${imgPath}' and some prose`), [])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("builds SdkPromptContentBlock[] with native SdkEncodedImageBlock + file reference notes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dsh-att-"))
    const imgPath = join(dir, "shot.png")
    const pdfPath = join(dir, "report.pdf")
    await writeFile(imgPath, Buffer.from([1, 2, 3, 4]))
    await writeFile(pdfPath, Buffer.from("%PDF-1.4\nhello"))

    try {
      const imgAtt = await loadAttachmentFromPath(imgPath)
      const pdfAtt = await loadAttachmentFromPath(pdfPath)
      assert.equal(imgAtt.kind, "image")
      assert.equal(pdfAtt.kind, "file")

      const clipAtt = createImageAttachmentFromBytes(Buffer.from([5, 6]), "image/webp", "clip.webp")
      const blocks = buildPromptContentBlocks("Summarize these", [imgAtt, pdfAtt, clipAtt])

      assert.equal(blocks.length, 3)
      assert.equal(blocks[0]?.type, "image")
      if (blocks[0]?.type === "image" && "data" in blocks[0]) {
        assert.equal(blocks[0].mimeType, "image/png")
        assert.equal(blocks[0].data, Buffer.from([1, 2, 3, 4]).toString("base64"))
      }
      assert.equal(blocks[1]?.type, "image")
      assert.equal(blocks[2]?.type, "text")
      if (blocks[2]?.type === "text") {
        assert.match(blocks[2].text, /report\.pdf/)
        assert.match(blocks[2].text, /application\/pdf/)
        assert.match(blocks[2].text, /Summarize these/)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
