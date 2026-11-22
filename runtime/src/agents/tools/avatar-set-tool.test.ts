/**
 * What `avatar_set` saves: a picture the decoder reads, re-encoded, on the
 * agent's contact card (operator ruling, 2026-10-27), as the operator's
 * choice. Nothing lands in the workspace. A format it cannot read is refused,
 * naming the formats that work, and nothing is saved.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { findA2aSharedAvatar } from "../../a2a/profile/avatar-store.js";
import { agentPictureDigest, readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { contactAvatarKey } from "../../flowdown/runtime/contact-avatar-key.js";
import { getContact } from "../../flowdown/runtime/contacts.js";

const paths = vi.hoisted(() => ({ config: "" }));

vi.mock("../../canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneConfigPath: () => paths.config,
}));

vi.mock("../../config/mutate.js", () => ({
  composeAgentsIntoConfig: (config: unknown) => config,
  mutateConfigFile: vi.fn(async () => undefined),
  SKIP_WRITE: Symbol("skip"),
}));

vi.mock("../../infra/domain-events/publishers.js", () => ({ emitAgentsUpdated: vi.fn() }));

const { createAvatarSetTool } = await import("./avatar-set-tool.js");

useAgentCardStoreForTests();

let dir = "";
let workspace = "";
let previousStateDir: string | undefined;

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
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = dir;
  workspace = path.join(dir, "workspace-main");
  paths.config = path.join(dir, "1p.json");
  await fs.writeFile(paths.config, JSON.stringify({ agents: { list: [{ id: "main", default: true, workspace }] } }));
});

afterEach(async () => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await fs.rm(dir, { recursive: true, force: true });
});

describe("avatar_set", () => {
  it("refuses a BMP, naming the formats that work, and saves nothing", async () => {
    const answer = await setAvatar("image/bmp", bmp());

    expect(answer).toMatchObject({ error: "unsupported_avatar_format" });
    expect(String(answer.message)).toContain("PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG");
    expect(readAgentCardName("main")?.avatarRef).toBeUndefined();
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
    it(`puts a ${mime} picture on the agent's card, re-encoded, as the operator's choice`, async () => {
      const input = await make();

      const answer = await setAvatar(mime, input);
      expect(answer).toMatchObject({ ok: true, agentId: "main" });

      const card = getContact(readAgentCardName("main")?.contactId ?? "");
      expect(card?.avatarRef).toBe(answer.avatarUrl);
      expect(card?.avatarSource).toBe("operator");
      // The digest of what it was made from, so a pool face reads as worn.
      expect(card?.metadata?.pictureDigest).toBe(agentPictureDigest(input));
      const saved = await fs.readFile(findA2aSharedAvatar(contactAvatarKey(card?.id ?? ""))?.filePath ?? "");
      // Kept as WebP whatever arrived (`agents/avatar-sizes.ts`).
      expect(saved.toString("latin1", 0, 4)).toBe("RIFF");
      expect(saved.toString("latin1", 8, 12)).toBe("WEBP");
      expect(Buffer.compare(saved, input)).not.toBe(0);
      // Nothing in the workspace: it is not the agent's picture any more.
      await expect(fs.stat(path.join(workspace, "avatar.webp"))).rejects.toThrow();
    });
  }
});
