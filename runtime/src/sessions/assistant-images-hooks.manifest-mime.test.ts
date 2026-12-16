/**
 * A tool file's manifest entry names the type its extension says, not `image/jpeg`.
 *
 * mai, 2026-10-27: an agent read a PDF from the operator's computer through
 * Sidekick's fs_read, which hands the file back as tool media. The hook stamped
 * every tool file that was not a `.png` as `image/jpeg`, so the chat drew the
 * PDF as a picture that could not load. Driven through the hook's own handler,
 * with only the workspace lookup and the hook API standing in.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dest = vi.hoisted(() => ({ dir: "" }));

vi.mock("./generated-media-destination.js", () => ({
  resolveGeneratedMediaDestination: () => ({
    workspaceId: "ws-test",
    workspaceDir: path.dirname(path.dirname(dest.dir)),
    dir: dest.dir,
  }),
  resolveGeneratedMediaDir: () => dest.dir,
}));

const { installAssistantImagesHook } = await import("./assistant-images-hooks.js");

type Handler = (event: unknown, ctx: unknown) => unknown;

let root: string;
let staging: string;
let writeHook: Handler;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-mime-"));
  staging = path.join(root, "tmp");
  dest.dir = path.join(root, "workspace", "media", "generated");
  fs.mkdirSync(staging, { recursive: true });
  const handlers: Record<string, Handler> = {};
  installAssistantImagesHook({
    logger: { info: () => {}, warn: () => {} },
    on: (event: string, fn: Handler) => {
      handlers[event] = fn;
    },
  } as never);
  writeHook = handlers.before_message_write;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function manifestFor(sessionKey: string, fileNames: string[]): Array<{ fileName: string; mimeType: string }> {
  const mediaUrls = fileNames.map((name) => {
    const filePath = path.join(staging, name);
    fs.writeFileSync(filePath, "bytes");
    return filePath;
  });
  const ctx = { sessionKey, agentId: "main" };
  writeHook({ message: { role: "toolResult", content: [], details: { media: { mediaUrls } } } }, ctx);
  const out = writeHook({ message: { role: "assistant", content: [{ type: "text", text: "Read it." }] } }, ctx) as {
    message: { content: Array<{ text: string }> };
  };
  const match = /<chat-attachments>([\s\S]*?)<\/chat-attachments>/.exec(out.message.content[0].text);
  expect(match).not.toBeNull();
  return JSON.parse(match![1]);
}

describe("tool media manifest types", () => {
  it("stamps a PDF read from the user's computer as application/pdf", () => {
    const [entry] = manifestFor("agent:main:pdf", ["1p-fs-read-7a9a.pdf"]);
    expect(entry).toMatchObject({ fileName: "1p-fs-read-7a9a.pdf", mimeType: "application/pdf" });
  });

  it("keeps pictures as the image type their extension names", () => {
    const types = manifestFor("agent:main:pictures", ["shot.png", "photo.jpg", "render.webp"]).map((e) => e.mimeType);
    expect(types).toEqual(["image/png", "image/jpeg", "image/webp"]);
  });

  it("stamps a file with no known extension as a generic file, never a picture", () => {
    const [entry] = manifestFor("agent:main:binary", ["1p-fs-read-b1.bin"]);
    expect(entry.mimeType).toBe("application/octet-stream");
  });

  it("does not copy or attach a nodes screen_capture result without details.media", () => {
    const capturePath = path.join(staging, "1p-screen-capture-1.jpg");
    fs.writeFileSync(capturePath, "jpeg-bytes");
    const ctx = { sessionKey: "agent:main:nodes-capture", agentId: "main" };

    writeHook(
      {
        message: {
          role: "toolResult",
          toolName: "nodes",
          content: [{ type: "text", text: `MEDIA:${capturePath}` }],
          details: { path: capturePath },
        },
      },
      ctx,
    );
    const out = writeHook({ message: { role: "assistant", content: [{ type: "text", text: "Checked it." }] } }, ctx);

    expect(out).toBeUndefined();
    expect(fs.existsSync(capturePath)).toBe(true);
    expect(fs.existsSync(path.join(dest.dir, "1p-screen-capture-1.jpg"))).toBe(false);
  });
});
