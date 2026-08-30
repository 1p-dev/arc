/**
 * Plugin-migration chunk 22: the pure half of assistant-image handling
 * (detect, save, rewrite), pinned before it moves into the gateway. The hook
 * that drives it has its own suite (assistant-images-hook.test.ts); this one
 * covers the module's logic directly, which nothing did before.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  detectAssistantImages,
  rewriteImageBlocks,
  saveAssistantImages,
} from "../../easyclaw/src/sessions/assistant-images.js";

const PNG_B64 = Buffer.from("png-bytes").toString("base64");
const JPG_B64 = Buffer.from("jpg-bytes").toString("base64");

describe("detectAssistantImages", () => {
  it("finds image blocks in each of the four wire shapes and keeps their indices", () => {
    const content = [
      { type: "text", text: "Here are your images" },
      { type: "image", image_url: { url: `data:image/webp;base64,${PNG_B64}` } },
      { type: "image", source: { type: "base64", data: JPG_B64, media_type: "image/jpeg" } },
      { type: "image", data: PNG_B64, mimeType: "image/gif" },
      { type: "image", inlineData: { data: PNG_B64, mimeType: "image/png" } },
      { type: "image", image_url: { url: "https://cdn.example/hosted.png" } },
    ];

    expect(detectAssistantImages(content)).toEqual([
      { blockIndex: 1, url: `data:image/webp;base64,${PNG_B64}`, mimeType: "image/webp" },
      { blockIndex: 2, url: `data:image/jpeg;base64,${JPG_B64}`, mimeType: "image/jpeg" },
      { blockIndex: 3, url: `data:image/gif;base64,${PNG_B64}`, mimeType: "image/gif" },
      { blockIndex: 4, url: `data:image/png;base64,${PNG_B64}`, mimeType: "image/png" },
      // A hosted URL with no data-URL mime defaults to PNG.
      { blockIndex: 5, url: "https://cdn.example/hosted.png", mimeType: "image/png" },
    ]);
  });

  it("defaults the mime to PNG when the block carries none", () => {
    expect(detectAssistantImages([{ type: "image", source: { type: "base64", data: JPG_B64 } }])).toEqual([
      { blockIndex: 0, url: `data:image/png;base64,${JPG_B64}`, mimeType: "image/png" },
    ]);
    expect(detectAssistantImages([{ type: "image", data: PNG_B64 }])).toEqual([
      { blockIndex: 0, url: `data:image/png;base64,${PNG_B64}`, mimeType: "image/png" },
    ]);
    expect(detectAssistantImages([{ type: "image", inlineData: { data: PNG_B64 } }])).toEqual([
      { blockIndex: 0, url: `data:image/png;base64,${PNG_B64}`, mimeType: "image/png" },
    ]);
  });

  it("ignores non-image blocks, empty payloads, non-objects and non-arrays", () => {
    expect(
      detectAssistantImages([
        { type: "text", image_url: { url: "data:image/png;base64,AAAA" } },
        { type: "image", image_url: { url: "" } },
        { type: "image", source: { type: "url", data: "AAAA" } },
        { type: "image", data: "" },
        { type: "image", inlineData: {} },
        { type: "image" },
        null,
        "image",
      ]),
    ).toEqual([]);
    expect(detectAssistantImages("not an array")).toEqual([]);
    expect(detectAssistantImages(undefined)).toEqual([]);
  });
});

describe("saveAssistantImages", () => {
  let mediaDir: string;

  beforeEach(() => {
    mediaDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lane22-images-")), "media", "generated");
  });

  afterEach(() => {
    fs.rmSync(path.dirname(path.dirname(mediaDir)), { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("does nothing, not even a mkdir, when there is no image block", async () => {
    await expect(saveAssistantImages({ content: [{ type: "text", text: "x" }], mediaDir })).resolves.toEqual([]);
    expect(fs.existsSync(mediaDir)).toBe(false);
  });

  it("decodes data URLs into gen-<uuid>.<ext> files under the media dir with the mime's extension", async () => {
    const content = [
      { type: "text", text: "two images" },
      { type: "image", image_url: { url: `data:image/png;base64,${PNG_B64}` } },
      { type: "image", source: { type: "base64", data: JPG_B64, media_type: "image/jpeg" } },
      { type: "image", data: PNG_B64, mimeType: "image/webp" },
      { type: "image", inlineData: { data: PNG_B64, mimeType: "image/gif" } },
    ];

    const saved = await saveAssistantImages({ content, mediaDir });

    expect(saved.map((s) => s.blockIndex)).toEqual([1, 2, 3, 4]);
    expect(saved.map((s) => s.mimeType)).toEqual(["image/png", "image/jpeg", "image/webp", "image/gif"]);
    expect(saved.map((s) => path.extname(s.localPath))).toEqual([".png", ".jpg", ".webp", ".gif"]);
    for (const image of saved) {
      expect(path.dirname(image.localPath)).toBe(mediaDir);
      expect(path.basename(image.localPath)).toMatch(/^gen-[0-9a-f-]{36}\.(png|jpg|webp|gif)$/);
    }
    expect(fs.readFileSync(saved[0]!.localPath, "utf8")).toBe("png-bytes");
    expect(fs.readFileSync(saved[1]!.localPath, "utf8")).toBe("jpg-bytes");
    expect(saved[0]!.originalUrl).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(new Set(saved.map((s) => s.localPath)).size).toBe(4);
  });

  it("fetches a hosted URL immediately and saves the bytes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(Buffer.from("hosted-bytes"), { status: 200 }),
    );
    const saved = await saveAssistantImages({
      content: [{ type: "image", image_url: { url: "https://cdn.example/x.png" } }],
      mediaDir,
    });

    expect(fetchSpy).toHaveBeenCalledWith("https://cdn.example/x.png", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(saved).toHaveLength(1);
    expect(fs.readFileSync(saved[0]!.localPath, "utf8")).toBe("hosted-bytes");
  });

  it("warns and skips a block that cannot be resolved, saving the others", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 404, statusText: "Not Found" }));
    const warns: string[] = [];
    const saved = await saveAssistantImages({
      content: [
        { type: "image", image_url: { url: "https://cdn.example/gone.png" } },
        { type: "image", image_url: { url: "data:image/png;base64" } },
        { type: "image", data: PNG_B64, mimeType: "image/png" },
      ],
      mediaDir,
      logger: { warn: (m) => warns.push(m) },
    });

    expect(saved.map((s) => s.blockIndex)).toEqual([2]);
    expect(warns).toEqual([
      "assistant-images: failed to save image block 0: Error: Failed to fetch image (404): Not Found",
      "assistant-images: failed to save image block 1: Error: Invalid data URL: no comma separator",
    ]);
  });
});

describe("rewriteImageBlocks", () => {
  it("returns the same array when nothing was saved", () => {
    const content = [{ type: "image", data: "x" }];
    expect(rewriteImageBlocks(content, [])).toBe(content);
  });

  it("replaces saved blocks with file references and leaves the rest untouched", () => {
    const content = [
      { type: "text", text: "t" },
      { type: "image", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "image", data: "BBBB", mimeType: "image/jpeg" },
    ];
    const rewritten = rewriteImageBlocks(content, [
      { blockIndex: 2, localPath: "/ws/media/generated/gen-1.jpg", mimeType: "image/jpeg", originalUrl: "data:image/jpeg;base64,BBBB" },
    ]);

    expect(rewritten).toEqual([
      { type: "text", text: "t" },
      { type: "image", image_url: { url: "data:image/png;base64,AAAA" } },
      {
        type: "image",
        data: "BBBB",
        mimeType: "image/jpeg",
        source: { type: "url", url: "file:///ws/media/generated/gen-1.jpg" },
        _originalUrl: "data:image/jpeg;base64,BBBB",
        _localPath: "/ws/media/generated/gen-1.jpg",
      },
    ]);
    expect(rewritten).not.toBe(content);
    expect(content[2]).toEqual({ type: "image", data: "BBBB", mimeType: "image/jpeg" });
  });
});
