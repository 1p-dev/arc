import { describe, expect, it } from "vitest";
import { buildFileToolContent, isTextMime } from "player-one/plugin-sdk/tool-file-content";

// A 1x1 PNG, small enough that the sanitiser leaves it alone.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");

describe("buildFileToolContent", () => {
  it("returns an image as an image block, not base64 text", async () => {
    // The whole point: base64 in a text block is billed as tokens and is
    // invisible to the model. workspace_read_file did exactly that for two
    // years, which is why an attached screenshot could not be looked at.
    const result = await buildFileToolContent({
      bytes: PNG_BYTES,
      mimeType: "image/png",
      fileName: "shot.png",
    });

    expect(result.kind).toBe("image");
    expect(result.encoding).toBe("image");
    expect(result.blocks).toHaveLength(1);
    expect((result.blocks[0] as { type: string }).type).toBe("image");
    expect(result.payloadText).not.toContain(PNG_BASE64);
  });

  it("corrects a mime that disagrees with the bytes", async () => {
    // A .png that is really a JPEG is common, and a provider rejects the
    // mismatch rather than guessing, so trust the bytes.
    const result = await buildFileToolContent({
      bytes: PNG_BYTES,
      mimeType: "image/jpeg",
      fileName: "mislabelled.jpg",
    });

    expect(result.mimeType).toBe("image/png");
  });

  it("leaves text exactly as it was", async () => {
    const result = await buildFileToolContent({
      bytes: Buffer.from("hello\nworld", "utf-8"),
      mimeType: "text/markdown",
      fileName: "notes.md",
    });

    expect(result.kind).toBe("text");
    expect(result.encoding).toBe("utf-8");
    expect(result.payloadText).toBe("hello\nworld");
    expect(result.blocks).toHaveLength(0);
  });

  it("leaves other binaries on the base64 payload", async () => {
    // Audio wants a transcript rather than bytes, but the Messages API has no
    // audio block to hand it back in, so this path is unchanged on purpose.
    const result = await buildFileToolContent({
      bytes: Buffer.from([0, 1, 2, 3]),
      mimeType: "audio/mpeg",
      fileName: "note.mp3",
    });

    expect(result.kind).toBe("base64");
    expect(result.encoding).toBe("base64");
    expect(result.payloadText).toBe(Buffer.from([0, 1, 2, 3]).toString("base64"));
    expect(result.blocks).toHaveLength(0);
  });

  it("never claims an image is visible when the sanitizer omits the image payload", async () => {
    const emptyPng = await buildFileToolContent({
      bytes: Buffer.alloc(0),
      mimeType: "image/png",
      fileName: "empty.png",
    });

    expect(emptyPng.kind).toBe("omitted");
    expect(emptyPng.encoding).toBe("omitted");
    expect(emptyPng.blocks).toHaveLength(0);
    expect(emptyPng.payloadText).not.toMatch(/visible in this result/i);
    expect(emptyPng.payloadText).toMatch(/omitted|could not be attached/i);

    const tooTight = await buildFileToolContent({
      bytes: PNG_BYTES,
      mimeType: "image/png",
      fileName: "tiny-limit.png",
      imageSanitization: { maxBytes: 1 },
    });

    expect(tooTight.kind).toBe("omitted");
    expect(tooTight.encoding).toBe("omitted");
    expect(tooTight.blocks).toHaveLength(0);
    expect(tooTight.payloadText).not.toMatch(/visible in this result/i);
    expect(tooTight.payloadText).toMatch(/omitted|could not be attached/i);
  });
});

describe("isTextMime", () => {
  it("recognises text and structured-text types", () => {
    expect(isTextMime("text/plain")).toBe(true);
    expect(isTextMime("application/json")).toBe(true);
    expect(isTextMime("APPLICATION/YAML")).toBe(true);
  });

  it("rejects binary types", () => {
    expect(isTextMime("image/png")).toBe(false);
    expect(isTextMime("application/pdf")).toBe(false);
  });
});
