/**
 * What `avatar_set` saves: a picture the decoder reads, re-encoded as WebP, so
 * what is on disk is always an image the avatar route can serve. A format it
 * cannot read is refused, naming the formats that work.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const paths = vi.hoisted(() => ({ config: "" }));

vi.mock("../../canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveEasyConfigPath: () => paths.config,
}));

vi.mock("../../config/mutate.js", () => ({
  composeAgentsIntoConfig: (config: unknown) => config,
  mutateConfigFile: vi.fn(async () => undefined),
  SKIP_WRITE: Symbol("skip"),
}));

vi.mock("../../infra/domain-events/publishers.js", () => ({ emitAgentsUpdated: vi.fn() }));

const { createAvatarSetTool } = await import("./avatar-set-tool.js");

let dir = "";
let workspace = "";

function bmp(): Buffer {
  const b = Buffer.alloc(54 + 8 * 2, 0x80);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(2, 18);
  b.writeInt32LE(2, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  return b;
}

async function picture(format: "png" | "jpeg" | "webp"): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  const base = sharp({ create: { width: 16, height: 16, channels: 3, background: "#4f46e5" } });
  const encoded = format === "png" ? base.png() : format === "jpeg" ? base.jpeg() : base.webp();
  return await encoded.toBuffer();
}

const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#16a34a"/></svg>',
);

async function setAvatar(mime: string, bytes: Buffer): Promise<Record<string, unknown>> {
  const result = await createAvatarSetTool("main").execute("call-1", {
    source: `data:${mime};base64,${bytes.toString("base64")}`,
  });
  return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "avatar-set-"));
  workspace = path.join(dir, "workspace-main");
  paths.config = path.join(dir, "openclaw.json");
  await fs.writeFile(paths.config, JSON.stringify({ agents: { list: [{ id: "main", default: true, workspace }] } }));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("avatar_set", () => {
  it("refuses a BMP, naming the formats that work, and saves nothing", async () => {
    const answer = await setAvatar("image/bmp", bmp());

    expect(answer).toMatchObject({ error: "unsupported_avatar_format" });
    expect(String(answer.message)).toContain("PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG");
    await expect(fs.stat(path.join(workspace, "avatar.webp"))).rejects.toThrow();
  });

  it("refuses something that is not a picture at all", async () => {
    expect(await setAvatar("image/png", Buffer.from("not a picture"))).toMatchObject({
      error: "unsupported_avatar_format",
    });
  });

  for (const [mime, make] of [
    ["image/png", () => picture("png")],
    ["image/jpeg", () => picture("jpeg")],
    ["image/webp", () => picture("webp")],
    ["image/svg+xml", async () => SVG],
  ] as const) {
    it(`saves a ${mime} picture re-encoded as WebP`, async () => {
      const input = await make();

      expect(await setAvatar(mime, input)).toMatchObject({ ok: true, agentId: "main" });

      const saved = await fs.readFile(path.join(workspace, "avatar.webp"));
      expect(saved.toString("latin1", 0, 4)).toBe("RIFF");
      expect(saved.toString("latin1", 8, 12)).toBe("WEBP");
      expect(Buffer.compare(saved, input)).not.toBe(0);
    });
  }
});
