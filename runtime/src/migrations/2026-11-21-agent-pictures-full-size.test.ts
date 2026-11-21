import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { AGENT_PICTURE_ENCODING, AGENT_PICTURE_MAX_EDGE } from "../agents/avatar-sizes.js";
import type { BundledPictureLocations } from "../agents/bundled-picture-sources.js";
import {
  AGENT_CARD_PICTURE_DIGEST_KEY,
  AGENT_CARD_PICTURE_ENCODING_KEY,
  agentCardPictureEncodingOf,
  agentPictureDigest,
  readAgentCardName,
} from "../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  AGENT_PICTURES_FULL_SIZE_ID,
  createAgentPicturesFullSizeMigration,
  migration,
} from "./2026-11-21-agent-pictures-full-size.js";
import { PLAYER_ONE_MIGRATIONS, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time sharpening of the pictures an instance's agents already have,
 * driven through the common runner as boot drives it (prepare, then run): every
 * platform picture made the old way (250 px, no encoding recorded) whose
 * digest names a file this build ships is made again from it at full size; a
 * picture the operator chose, one with no shipped source and one a boot has
 * already made the new way are left as they are; and once.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");

let stateDir = "";
let shippedDir = "";
let savedStateDir: string | undefined;
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

function locations(): BundledPictureLocations {
  return {
    assetsDir: path.join(shippedDir, "avatars"),
    poolDir: path.join(shippedDir, "avatars", "pool"),
    templatesDir: path.join(shippedDir, "templates"),
  };
}

const MARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#0f766e"/></svg>';

async function sharpOf() {
  return (await import("sharp")).default;
}

async function solid(size: number, colour: string, format: "webp" | "png"): Promise<Buffer> {
  const sharp = await sharpOf();
  const image = sharp({ create: { width: size, height: size, channels: 3, background: colour } });
  return await (format === "webp" ? image.webp() : image.png()).toBuffer();
}

function ship(relative: string, bytes: Buffer | string): Buffer {
  const file = path.join(shippedDir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
}

async function boot() {
  const migrations = [createAgentPicturesFullSizeMigration({ locations })];
  const prepared = await preparePlayerOneMigrations({ migrations, log });
  return runPlayerOneMigrations({ migrations, log, prepared }).results;
}

/** A card with the platform's picture made the old way: a 250 px file and no encoding recorded. */
async function oldPicture(agentId: string, sourceDigest: string, source: "platform" | "operator" = "platform") {
  ensureAgentCard({ agentId, name: agentId });
  const placed = await setAgentCardPicture({
    agentId,
    bytes: await solid(250, "#888888", "png"),
    source,
    digest: sourceDigest,
  });
  expect(placed.ok).toBe(true);
  const contactId = readAgentCardName(agentId)?.contactId ?? "";
  const metadata = { ...getContact(contactId)?.metadata };
  delete metadata[AGENT_CARD_PICTURE_ENCODING_KEY];
  getOrchestrationDb()
    .prepare("UPDATE contacts SET metadata = ? WHERE id = ?")
    .run(JSON.stringify(metadata), contactId);
  return contactId;
}

function card(agentId: string) {
  return getContact(readAgentCardName(agentId)?.contactId ?? "");
}

async function keptEdge(agentId: string) {
  const found = findA2aSharedAvatar(contactAvatarKey(card(agentId)?.id ?? ""));
  const meta = await (await sharpOf())(fs.readFileSync(found?.filePath ?? "")).metadata();
  return { format: meta.format, edge: Math.max(meta.width ?? 0, meta.height ?? 0) };
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pictures-full-size-"));
  shippedDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pictures-shipped-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(shippedDir, { recursive: true, force: true });
});

describe("the one-time full-size agent pictures", () => {
  it("is registered with the common runner, which every install runs at boot, and prepares first", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(AGENT_PICTURES_FULL_SIZE_ID);
    expect(typeof migration.prepare).toBe("function");
  });

  it("makes a platform picture again from the shipped file its digest names, wherever it ships", async () => {
    const asset = agentPictureDigest(ship("avatars/coder.webp", await solid(1400, "#4f46e5", "webp")));
    const mark = agentPictureDigest(ship("avatars/harnesses/mark.svg", MARK_SVG));
    const pool = agentPictureDigest(ship("avatars/pool/face.webp", await solid(1300, "#b91c1c", "webp")));
    const pack = agentPictureDigest(ship("templates/packs/pack-a/avatar.png", await solid(1200, "#15803d", "png")));
    await oldPicture("coder", asset);
    await oldPicture("robin", mark);
    await oldPicture("pia", pool);
    await oldPicture("pax", pack);

    expect(await boot()).toEqual([
      expect.objectContaining({ id: AGENT_PICTURES_FULL_SIZE_ID, outcome: "ran", verified: true }),
    ]);

    for (const [agentId, digest, edge] of [
      ["coder", asset, AGENT_PICTURE_MAX_EDGE],
      ["pia", pool, AGENT_PICTURE_MAX_EDGE],
      ["pax", pack, AGENT_PICTURE_MAX_EDGE],
      // A drawn SVG is as big as the SVG says: never enlarged.
      ["robin", mark, 512],
    ] as const) {
      const held = card(agentId);
      expect(held?.avatarSource, agentId).toBe("platform");
      expect(held?.metadata?.[AGENT_CARD_PICTURE_DIGEST_KEY], agentId).toBe(digest);
      expect(agentCardPictureEncodingOf(held?.metadata), agentId).toBe(AGENT_PICTURE_ENCODING);
      expect(await keptEdge(agentId), agentId).toEqual({ format: "webp", edge });
    }
    expect(lines).toContainEqual(expect.stringContaining("evt=agent_pictures_full_size sharpened=4 candidates=4"));
  });

  it("leaves a picture the operator chose as it is, even when its bytes are a shipped file", async () => {
    const asset = agentPictureDigest(ship("avatars/coder.webp", await solid(1400, "#4f46e5", "webp")));
    await oldPicture("coder", asset, "operator");
    const before = card("coder");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    const after = card("coder");
    expect(after?.avatarSource).toBe("operator");
    expect(after?.avatarRef).toBe(before?.avatarRef);
    expect(await keptEdge("coder")).toEqual({ format: "webp", edge: 250 });
  });

  it("leaves a picture with no shipped source at 250 px, says so once, and is still marked", async () => {
    await oldPicture("uploaded", agentPictureDigest(Buffer.from("an upload nobody kept")));
    const before = card("uploaded");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(card("uploaded")?.avatarRef).toBe(before?.avatarRef);
    expect(lines.filter((line) => line.includes("evt=agent_picture_full_size_skipped agent=uploaded"))).toHaveLength(1);
  });

  it("does not touch a picture already made the new way, or a card whose digest is no digest", async () => {
    ensureAgentCard({ agentId: "fresh", name: "fresh" });
    await setAgentCardPicture({ agentId: "fresh", bytes: await solid(300, "#111111", "png"), source: "platform" });
    const fresh = card("fresh");
    // A digest that is a path, not a hex string: never a candidate, never a path to read.
    const hostile = await oldPicture("hostile", "../../etc/passwd");
    getOrchestrationDb()
      .prepare("UPDATE contacts SET metadata = ? WHERE id = ?")
      .run(JSON.stringify({ [AGENT_CARD_PICTURE_DIGEST_KEY]: "../../etc/passwd" }), hostile);
    const hostileBefore = card("hostile");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(card("fresh")?.avatarRef).toBe(fresh?.avatarRef);
    expect(card("hostile")?.avatarRef).toBe(hostileBefore?.avatarRef);
  });

  it("reads only real files from the shipped folders: a link in one is no source", async () => {
    const outside = path.join(shippedDir, "elsewhere", "real.webp");
    const bytes = await solid(1400, "#4f46e5", "webp");
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, bytes);
    fs.mkdirSync(path.join(shippedDir, "avatars"), { recursive: true });
    fs.symlinkSync(outside, path.join(shippedDir, "avatars", "coder.webp"));
    await oldPicture("coder", agentPictureDigest(bytes));
    const before = card("coder");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(card("coder")?.avatarRef).toBe(before?.avatarRef);
    expect(await keptEdge("coder")).toEqual({ format: "webp", edge: 250 });
  });

  it("leaves a card whose picture changed between prepare and run", async () => {
    const asset = agentPictureDigest(ship("avatars/coder.webp", await solid(1400, "#4f46e5", "webp")));
    const contactId = await oldPicture("coder", asset);
    const migrations = [createAgentPicturesFullSizeMigration({ locations })];
    const prepared = await preparePlayerOneMigrations({ migrations, log });

    // The operator picks their own between the two.
    getOrchestrationDb().prepare("UPDATE contacts SET avatarSource = 'operator' WHERE id = ?").run(contactId);
    const before = card("coder");
    runPlayerOneMigrations({ migrations, log, prepared });

    expect(card("coder")?.avatarSource).toBe("operator");
    expect(card("coder")?.avatarRef).toBe(before?.avatarRef);
    expect(await keptEdge("coder")).toEqual({ format: "webp", edge: 250 });
  });

  it("runs once: a second boot changes nothing", async () => {
    const asset = agentPictureDigest(ship("avatars/coder.webp", await solid(1400, "#4f46e5", "webp")));
    await oldPicture("coder", asset);
    await boot();
    const once = card("coder")?.avatarRef;
    lines = [];

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "already-marked" })]);

    expect(card("coder")?.avatarRef).toBe(once);
    expect(lines).toEqual([]);
  });

  it("is marked without running where no picture was made the old way", async () => {
    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);
  });

  it("is not ready, and writes nothing, on a boot that did not prepare", async () => {
    const asset = agentPictureDigest(ship("avatars/coder.webp", await solid(1400, "#4f46e5", "webp")));
    await oldPicture("coder", asset);
    const before = card("coder")?.avatarRef;

    expect(() => migration.run({ db: undefined as never, log })).toThrow(/not prepared/);
    expect(migration.verify({ db: undefined as never, log })).toBe(false);
    expect(card("coder")?.avatarRef).toBe(before);
  });
});
