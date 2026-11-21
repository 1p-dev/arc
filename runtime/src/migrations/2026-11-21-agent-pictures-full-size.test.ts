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
import { setContactAvatarByOperator } from "../flowdown/runtime/contact-avatar.js";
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
 * picture of an agent's own (the platform's or the operator's) made the old way
 * (250 px, no encoding recorded) whose digest names a file this build ships is
 * made again from it at full size, whoever chose it, and keeps its source; a
 * person's own upload, one with no shipped source, a stale digest over the
 * operator's own upload, an imported agent's picture and one a boot has already
 * made the new way are left as they are; and once.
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

async function sharpOf() {
  return (await import("sharp")).default;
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

/** The old encoding of a picture: 250 px on the long edge, a 256-color palette PNG. */
async function asOld(original: Buffer): Promise<Buffer> {
  const sharp = await sharpOf();
  return await sharp(original)
    .resize(250, 250, { fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 9, palette: true, effort: 7 })
    .toBuffer();
}

/** The card as a build before the encoding number existed left it: no `pictureEncoding`. */
function recordNoEncoding(contactId: string): void {
  const metadata = { ...getContact(contactId)?.metadata };
  delete metadata[AGENT_CARD_PICTURE_ENCODING_KEY];
  getOrchestrationDb()
    .prepare("UPDATE contacts SET metadata = ? WHERE id = ?")
    .run(JSON.stringify(metadata), contactId);
}

/**
 * An agent whose card wears `shipped` the old way, filed under `source`: the
 * 250 px palette PNG a build before this one kept, with the digest of the
 * shipped file it was made from.
 */
async function oldPicture(agentId: string, shipped: Buffer, source: "platform" | "operator" = "platform") {
  return await oldPictureOf(agentId, await asOld(shipped), agentPictureDigest(shipped), source);
}

/** The same, for a picture that is not a shipped one's, under whatever digest the card records. */
async function oldPictureOf(
  agentId: string,
  kept: Buffer,
  sourceDigest: string,
  source: "platform" | "operator" = "platform",
) {
  ensureAgentCard({ agentId, name: agentId });
  const placed = await setAgentCardPicture({ agentId, bytes: kept, source, digest: sourceDigest });
  expect(placed.ok).toBe(true);
  const contactId = readAgentCardName(agentId)?.contactId ?? "";
  recordNoEncoding(contactId);
  return contactId;
}

function updatedAt(contactId: string): unknown {
  return (
    getOrchestrationDb().prepare("SELECT updatedAt FROM contacts WHERE id = ?").get(contactId) as { updatedAt: unknown }
  ).updatedAt;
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

/** A shipped picture: not a flat color, so a different picture is far from it. */
async function shippedPicture(
  size: number,
  from: string,
  to: string,
  format: "webp" | "png" = "webp",
): Promise<Buffer> {
  const sharp = await sharpOf();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><rect width="${size}" height="${size}" fill="url(#g)"/></svg>`;
  const image = sharp(Buffer.from(svg));
  return await (format === "webp" ? image.webp() : image.png()).toBuffer();
}

function dataUrl(bytes: Buffer): string {
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

describe("the one-time full-size agent pictures", () => {
  it("is registered with the common runner, which every install runs at boot, and prepares first", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(AGENT_PICTURES_FULL_SIZE_ID);
    expect(typeof migration.prepare).toBe("function");
  });

  it("makes a platform picture again from the shipped file its digest names, wherever it ships", async () => {
    const asset = ship("avatars/coder.webp", await shippedPicture(1400, "#4f46e5", "#ffffff"));
    const pool = ship("avatars/pool/face.webp", await shippedPicture(1300, "#b91c1c", "#fde68a"));
    const pack = ship("templates/packs/pack-a/avatar.png", await shippedPicture(1200, "#15803d", "#0f172a", "png"));
    await oldPicture("coder", asset);
    await oldPicture("pia", pool);
    await oldPicture("pax", pack);

    expect(await boot()).toEqual([
      expect.objectContaining({ id: AGENT_PICTURES_FULL_SIZE_ID, outcome: "ran", verified: true }),
    ]);

    for (const [agentId, shipped] of [
      ["coder", asset],
      ["pia", pool],
      ["pax", pack],
    ] as const) {
      const held = card(agentId);
      expect(held?.avatarSource, agentId).toBe("platform");
      expect(held?.metadata?.[AGENT_CARD_PICTURE_DIGEST_KEY], agentId).toBe(agentPictureDigest(shipped));
      expect(agentCardPictureEncodingOf(held?.metadata), agentId).toBe(AGENT_PICTURE_ENCODING);
      expect(await keptEdge(agentId), agentId).toEqual({ format: "webp", edge: AGENT_PICTURE_MAX_EDGE });
    }
    expect(lines).toContainEqual(
      expect.stringContaining("evt=agent_pictures_full_size sharpened=3 operator=0 candidates=3"),
    );
  });

  it("makes a spare-pool face an agent took through avatar_set again, as the operator's choice still", async () => {
    // avatar_set files the picture as the operator's, with the digest of the pool file it was made from.
    const face = ship("avatars/pool/face.webp", await shippedPicture(1300, "#b91c1c", "#fde68a"));
    const contactId = await oldPicture("pia", face, "operator");
    const before = card("pia");
    const editedAt = updatedAt(contactId);

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "ran", verified: true })]);

    const after = card("pia");
    expect(after?.avatarSource).toBe("operator");
    expect(after?.metadata?.[AGENT_CARD_PICTURE_DIGEST_KEY]).toBe(agentPictureDigest(face));
    expect(agentCardPictureEncodingOf(after?.metadata)).toBe(AGENT_PICTURE_ENCODING);
    expect(after?.avatarRef).not.toBe(before?.avatarRef);
    // The same picture at a new size is not a new edit by the operator.
    expect(updatedAt(contactId)).toBe(editedAt);
    expect(await keptEdge("pia")).toEqual({ format: "webp", edge: AGENT_PICTURE_MAX_EDGE });
    expect(lines).toContainEqual(expect.stringContaining("sharpened=1 operator=1 candidates=1"));
  });

  it("leaves a person's own upload as it is: its digest names no shipped file", async () => {
    ship("avatars/pool/face.webp", await shippedPicture(1300, "#b91c1c", "#fde68a"));
    const upload = await shippedPicture(400, "#0ea5e9", "#1e293b", "png");
    await oldPictureOf("uploaded", await asOld(upload), agentPictureDigest(upload), "operator");
    const before = card("uploaded");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(card("uploaded")?.avatarRef).toBe(before?.avatarRef);
    expect(card("uploaded")?.avatarSource).toBe("operator");
    expect(await keptEdge("uploaded")).toEqual({ format: "webp", edge: 250 });
    expect(lines.filter((line) => line.includes("evt=agent_picture_full_size_skipped agent=uploaded"))).toHaveLength(1);
  });

  it("leaves the operator's own upload over a shipped picture, though the card's digest still names the shipped one", async () => {
    // A core agent's picture is the platform's, with the digest of its asset. The operator then replaces it on the
    // Contacts page, which files the upload and leaves the digest of the picture before it.
    const asset = ship("avatars/coder.webp", await shippedPicture(1400, "#4f46e5", "#ffffff"));
    const contactId = await oldPicture("coder", asset);
    const own = await shippedPicture(400, "#16a34a", "#0f172a", "png");
    const chosen = await setContactAvatarByOperator({ contactId, image: dataUrl(own) });
    expect(chosen.ok).toBe(true);
    recordNoEncoding(contactId);
    // Control on the fixture: the digest really is stale, and the card really is the operator's.
    expect(card("coder")?.metadata?.[AGENT_CARD_PICTURE_DIGEST_KEY]).toBe(agentPictureDigest(asset));
    expect(card("coder")?.avatarSource).toBe("operator");
    const before = card("coder");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(card("coder")?.avatarRef).toBe(before?.avatarRef);
    // The Contacts page keeps what it is sent at the peer size, and the migration left it so.
    expect(await keptEdge("coder")).toEqual({ format: "webp", edge: 250 });
    expect(
      lines.some(
        (line) => line.includes("agent=coder") && line.includes("the operator's own and no longer the shipped one"),
      ),
    ).toBe(true);
  });

  it("leaves an imported agent's picture, which is its peer's, whatever its digest names", async () => {
    const asset = ship("avatars/coder.webp", await shippedPicture(1400, "#4f46e5", "#ffffff"));
    const contactId = await oldPicture("remote", asset);
    getOrchestrationDb().prepare("UPDATE contacts SET avatarSource = 'peer' WHERE id = ?").run(contactId);
    const before = card("remote");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(card("remote")?.avatarRef).toBe(before?.avatarRef);
    expect(card("remote")?.avatarSource).toBe("peer");
  });

  it("leaves a picture with no shipped source at 250 px, says so once, and is still marked", async () => {
    await oldPictureOf(
      "uploaded",
      await asOld(await shippedPicture(400, "#0ea5e9", "#1e293b", "png")),
      agentPictureDigest(Buffer.from("an upload nobody kept")),
    );
    const before = card("uploaded");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(card("uploaded")?.avatarRef).toBe(before?.avatarRef);
    expect(lines.filter((line) => line.includes("evt=agent_picture_full_size_skipped agent=uploaded"))).toHaveLength(1);
  });

  it("does not touch a picture already made the new way, or a card whose digest is no digest", async () => {
    ensureAgentCard({ agentId: "fresh", name: "fresh" });
    await setAgentCardPicture({
      agentId: "fresh",
      bytes: await shippedPicture(300, "#111111", "#999999", "png"),
      source: "platform",
    });
    const fresh = card("fresh");
    // A digest that is a path, not a hex string: never a candidate, never a path to read.
    const hostile = await oldPictureOf(
      "hostile",
      await asOld(await shippedPicture(300, "#222222", "#aaaaaa", "png")),
      "../../etc/passwd",
    );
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
    const bytes = await shippedPicture(1400, "#4f46e5", "#ffffff");
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, bytes);
    fs.mkdirSync(path.join(shippedDir, "avatars"), { recursive: true });
    fs.symlinkSync(outside, path.join(shippedDir, "avatars", "coder.webp"));
    await oldPicture("coder", bytes);
    const before = card("coder");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);

    expect(card("coder")?.avatarRef).toBe(before?.avatarRef);
    expect(await keptEdge("coder")).toEqual({ format: "webp", edge: 250 });
  });

  it("writes no picture through a link planted under the card's key: the link is replaced, and the old file goes", async () => {
    const asset = ship("avatars/coder.webp", await shippedPicture(1400, "#4f46e5", "#ffffff"));
    const contactId = await oldPicture("coder", asset);
    const key = contactAvatarKey(contactId);
    const directory = path.join(stateDir, "a2a", "shared-avatars");
    // A build before this one kept a .png; a link sits where the new file goes (it hides behind the .png in the lookup).
    fs.renameSync(path.join(directory, `${key}.webp`), path.join(directory, `${key}.png`));
    const victim = path.join(stateDir, "1p.json");
    fs.writeFileSync(victim, "{}");
    fs.symlinkSync(victim, path.join(directory, `${key}.webp`));

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "ran", verified: true })]);

    expect(fs.readFileSync(victim, "utf8")).toBe("{}");
    expect(fs.lstatSync(path.join(directory, `${key}.webp`)).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(directory, `${key}.png`))).toBe(false);
    expect(await keptEdge("coder")).toEqual({ format: "webp", edge: AGENT_PICTURE_MAX_EDGE });
  });

  it("leaves a card whose picture changed between prepare and run", async () => {
    const asset = ship("avatars/coder.webp", await shippedPicture(1400, "#4f46e5", "#ffffff"));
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
    const asset = ship("avatars/coder.webp", await shippedPicture(1400, "#4f46e5", "#ffffff"));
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
    const asset = ship("avatars/coder.webp", await shippedPicture(1400, "#4f46e5", "#ffffff"));
    await oldPicture("coder", asset);
    const before = card("coder")?.avatarRef;

    expect(() => migration.run({ db: undefined as never, log })).toThrow(/not prepared/);
    expect(migration.verify({ db: undefined as never, log })).toBe(false);
    expect(card("coder")?.avatarRef).toBe(before);
  });
});
