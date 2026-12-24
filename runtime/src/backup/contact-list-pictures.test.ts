/**
 * A contact's own picture travels with its contact list, and arrives
 * re-encoded under that contact's key on the other instance (operator ruling,
 * 2026-10-27: card pictures travel with backups and agent packs). Peers'
 * pictures are a cache: they stay behind, and a row naming one is cleared for
 * this instance to fetch again. Nothing a hostile bundle names is
 * served or overwritten: a picture is read only for a contact the bundle
 * restores, from a name derived from its id, and a row keeps only a picture it
 * may show here. Real store, real sharp, in-memory orchestration database,
 * one temporary state dir per instance.
 */
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import { a2aSharedAvatarPath, findA2aSharedAvatar, writeA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { resolveAgentAvatarFile } from "../agents/identity-avatar.js";
import type { PlayerOneConfig } from "../config/config.js";
import { agentPictureDigest, readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { setContactAvatarByOperator } from "../flowdown/runtime/contact-avatar.js";
import { createContact, createContactList, getContact, mergeContacts } from "../flowdown/runtime/contacts.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { createAgentCardFacesMigration } from "../migrations/2026-10-27-agent-card-faces.js";
import { preparePlayerOneMigrations, runPlayerOneMigrations } from "../migrations/index.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import { contactListApplier } from "./apply-knowledge.js";
import { withRestoredContactAvatars } from "./contact-list-pictures.js";
import type { ManifestEntity } from "./manifest.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { contactListPacker } from "./pack-knowledge.js";
import type { ZipPartWriter } from "./zip-stream.js";

useAgentCardStoreForTests();

const contactAvatarKeyCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("../flowdown/runtime/contact-avatar-key.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../flowdown/runtime/contact-avatar-key.js")>();
  return {
    ...actual,
    contactAvatarKey(contactId: string): string {
      contactAvatarKeyCalls.count += 1;
      return actual.contactAvatarKey(contactId);
    },
  };
});

const MAIN = "list_main";
const SEGMENT = flowArchiveSegment(MAIN);
/** `RIFF`, a size, then `WEBP`: what every picture the store keeps starts with now (`agents/avatar-sizes.ts`). */
function isWebp(bytes: Buffer | null | undefined): boolean {
  return Boolean(bytes) && bytes!.toString("latin1", 0, 4) === "RIFF" && bytes!.toString("latin1", 8, 12) === "WEBP";
}
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");

let scratch: string;
let staging: string;
let previousStateDir: string | undefined;

/** Each instance has its own state dir, so its own picture store. */
function useInstance(name: string): void {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = dir;
}

/** The other instance: a fresh orchestration store and picture store. */
function moveToTarget(): void {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(":memory:");
  useInstance("target");
}

async function solid(colour: string, size = 64): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return await sharp({ create: { width: size, height: size, channels: 3, background: colour } })
    .png()
    .toBuffer();
}

function dataUrl(bytes: Buffer): string {
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

/** What `extractPrefix` leaves on disk, without the zip in between. */
function stagingWriter(dir: string): ZipPartWriter {
  const put = (name: string, bytes: Buffer) => {
    const target = path.join(dir, ...name.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  };
  const writer = {
    openPartNumber: 1,
    async append(name: string, data: Buffer | string) {
      put(name, Buffer.isBuffer(data) ? data : Buffer.from(data));
    },
    async appendHandle(handle: FileHandle, size: number, name: string) {
      const bytes = Buffer.alloc(size);
      await handle.read(bytes, 0, size, 0);
      put(name, bytes);
    },
  };
  return writer as unknown as ZipPartWriter;
}

async function packList(): Promise<ManifestEntity> {
  return await contactListPacker.pack(MAIN, {
    writer: stagingWriter(staging),
    includeSecrets: false,
    includeWorkspaceFiles: false,
    includeAgentSkills: false,
  });
}

async function applyList(entity: ManifestEntity, fsUndo?: Array<() => void | Promise<void>>): Promise<void> {
  await contactListApplier.apply(entity, {
    stagingDir: staging,
    resolution: "overwrite",
    includeSecrets: false,
    ...(fsUndo ? { fsUndo } : {}),
  });
}

function bundlePath(): string {
  return path.join(staging, "contactLists", SEGMENT, "bundle.json");
}

function stagedPictures(): string[] {
  const dir = path.join(staging, "contactLists", SEGMENT, "pictures");
  return fs.existsSync(dir) ? fs.readdirSync(dir).toSorted() : [];
}

function storedBytes(contactId: string): Buffer | null {
  const found = findA2aSharedAvatar(contactAvatarKey(contactId));
  return found ? fs.readFileSync(found.filePath) : null;
}

function row(contactId: string): Record<string, unknown> | undefined {
  return getOrchestrationDb()
    .prepare("SELECT * FROM contacts WHERE id = ?")
    .get(...sqlParams(contactId)) as Record<string, unknown> | undefined;
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "contact-list-pictures-"));
  staging = path.join(scratch, "staging");
  fs.mkdirSync(staging, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  useInstance("source");
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a contact's own picture travels with its contact list", () => {
  it("an agent card's and a person's picture arrive re-encoded under their keys, with who chose them", async () => {
    const card = ensureAgentCard({ agentId: "writer", name: "Wren" });
    const face = await solid("#4f46e5", 400);
    expect((await setAgentCardPicture({ agentId: "writer", bytes: face, source: "platform" })).ok).toBe(true);
    const person = createContact({ displayName: "Ada", kind: "customer" });
    expect(
      (await setContactAvatarByOperator({ contactId: person.id, image: dataUrl(await solid("#16a34a")) })).ok,
    ).toBe(true);
    const sourceCardBytes = storedBytes(card.id);

    const entity = await packList();
    expect(stagedPictures()).toEqual(
      [`${contactAvatarKey(card.id)}.webp`, `${contactAvatarKey(person.id)}.webp`].toSorted(),
    );
    expect((JSON.parse(fs.readFileSync(bundlePath(), "utf8")) as { pictures: string[] }).pictures.toSorted()).toEqual(
      [card.id, person.id].toSorted(),
    );

    moveToTarget();
    expect(findA2aSharedAvatar(contactAvatarKey(card.id))).toBeNull();
    await applyList(entity);

    const restoredCard = getContact(card.id);
    expect(restoredCard?.avatarSource).toBe("platform");
    expect(restoredCard?.avatarRef).toMatch(new RegExp(`^/__avatars__/shared/${contactAvatarKey(card.id)}\\?v=`));
    // The digest of what it was made from goes with it, so the asset sync reads it as unchanged.
    expect(restoredCard?.metadata).toMatchObject({ pictureDigest: agentPictureDigest(face) });
    expect(isWebp(storedBytes(card.id))).toBe(true);
    // Re-encoding the stored picture again gives the same picture back.
    const sharp = (await import("sharp")).default;
    expect((await sharp(storedBytes(card.id)!).metadata()).width).toBe(
      (await sharp(sourceCardBytes!).metadata()).width,
    );
    // Every reader of an agent's picture finds it.
    expect(readAgentCardName("writer")?.avatarRef).toBe(restoredCard?.avatarRef);
    expect(resolveAgentAvatarFile("writer")).toBeTruthy();

    expect(getContact(person.id)).toMatchObject({ avatarSource: "operator" });
    expect(getContact(person.id)?.avatarRef).toContain(contactAvatarKey(person.id));
    expect(storedBytes(person.id)).not.toBeNull();
  });

  it("a peer's picture is a cache: no file travels, and the row stops naming it, for this instance to fetch again", async () => {
    const speaker = createContact({ displayName: "Remote", kind: "external" });
    const peerKey = "peer-0123456789abcdef0123456789abcdef01234567";
    const stored = await writeA2aSharedAvatar({
      key: peerKey,
      bytes: ONE_PIXEL_PNG,
      type: { contentType: "image/png", ext: ".png" },
    });
    const peerRef = a2aSharedAvatarPath(peerKey, stored!.modifiedMs);
    getOrchestrationDb()
      .prepare("UPDATE contacts SET avatarRef = ?, avatarSource = 'peer' WHERE id = ?")
      .run(...sqlParams(peerRef, speaker.id));

    const entity = await packList();
    expect(stagedPictures()).toEqual([]);

    moveToTarget();
    await applyList(entity);
    // A row may name a cache file whatever its relation to that peer (review,
    // 2026-10-27), and the file does not travel: the reference is cleared.
    expect(row(speaker.id)).toMatchObject({ avatarRef: null, avatarSource: null });
    expect(findA2aSharedAvatar(peerKey)).toBeNull();
  });

  it("a contact whose id another list holds here arrives under a new id, and its picture follows it", async () => {
    const person = createContact({ displayName: "Ada", kind: "customer" });
    await setContactAvatarByOperator({ contactId: person.id, image: dataUrl(await solid("#16a34a")) });
    const entity = await packList();

    moveToTarget();
    createContactList({ id: "list_other", name: "Other" });
    const theirs = createContact({ id: person.id, listId: "list_other", displayName: "Not Ada", kind: "customer" });
    const theirPicture = await solid("#dc2626");
    await setContactAvatarByOperator({ contactId: theirs.id, image: dataUrl(theirPicture) });
    const theirStored = storedBytes(theirs.id);

    await applyList(entity);

    const arrived = getOrchestrationDb()
      .prepare("SELECT id, avatarRef FROM contacts WHERE listId = ? AND displayName = 'Ada'")
      .get(...sqlParams(MAIN)) as { id: string; avatarRef: string };
    expect(arrived.id).not.toBe(person.id);
    expect(arrived.avatarRef).toContain(contactAvatarKey(arrived.id));
    expect(storedBytes(arrived.id)).not.toBeNull();
    // The contact that holds the id here keeps its own picture, untouched.
    expect(storedBytes(theirs.id)?.equals(theirStored!)).toBe(true);
    expect(getContact(theirs.id)?.avatarRef).toContain(contactAvatarKey(theirs.id));
  });

  it("a merged contact's picture travels as the picture of the contact it went into", async () => {
    const into = createContact({ displayName: "Ada", kind: "customer" });
    const from = createContact({ displayName: "Ada L.", kind: "customer" });
    await setContactAvatarByOperator({ contactId: from.id, image: dataUrl(await solid("#16a34a")) });
    expect((await mergeContacts({ from: from.id, into: into.id, by: "operator" })).ok).toBe(true);
    // The merge keeps the picture under the merged contact's key.
    expect(getContact(into.id)?.avatarRef).toContain(contactAvatarKey(from.id));

    const entity = await packList();
    expect(stagedPictures()).toEqual([`${contactAvatarKey(into.id)}.webp`]);

    moveToTarget();
    await applyList(entity);
    expect(getContact(into.id)?.avatarRef).toContain(contactAvatarKey(into.id));
    expect(storedBytes(into.id)).not.toBeNull();
  });

  it("a failed import puts the store back: the picture it replaced, and none where there was none", async () => {
    const person = createContact({ displayName: "Ada", kind: "customer" });
    const card = ensureAgentCard({ agentId: "writer", name: "Wren" });
    await setContactAvatarByOperator({ contactId: person.id, image: dataUrl(await solid("#16a34a")) });
    await setAgentCardPicture({ agentId: "writer", bytes: await solid("#4f46e5"), source: "operator" });
    const entity = await packList();

    moveToTarget();
    // The target already has this contact (the same id, in this list) with a picture of its own.
    createContact({ id: person.id, displayName: "Ada", kind: "customer" });
    await setContactAvatarByOperator({ contactId: person.id, image: dataUrl(await solid("#dc2626")) });
    const before = storedBytes(person.id);

    const undo: Array<() => void | Promise<void>> = [];
    await applyList(entity, undo);
    expect(storedBytes(person.id)?.equals(before!)).toBe(false);
    expect(storedBytes(card.id)).not.toBeNull();

    for (const step of undo.toReversed()) {
      await step();
    }
    expect(storedBytes(person.id)?.equals(before!)).toBe(true);
    expect(storedBytes(card.id)).toBeNull();
  });

  it("a bundle an older build wrote, with no pictures beside it, clears a picture nothing here holds", async () => {
    const card = ensureAgentCard({ agentId: "writer", name: "Wren" });
    const face = await solid("#4f46e5");
    await setAgentCardPicture({ agentId: "writer", bytes: face, source: "platform" });
    const entity = await packList();
    // What an older build wrote: no `pictures`, nothing beside the bundle.
    const bundle = JSON.parse(fs.readFileSync(bundlePath(), "utf8")) as Record<string, unknown>;
    delete bundle.pictures;
    fs.writeFileSync(bundlePath(), JSON.stringify(bundle));
    fs.rmSync(path.join(staging, "contactLists", SEGMENT, "pictures"), { recursive: true });

    moveToTarget();
    await applyList(entity);
    expect(row(card.id)).toMatchObject({ avatarRef: null, avatarSource: null });
    // Its digest goes with it, so a built-in agent's asset is filed again on the next boot.
    expect(getContact(card.id)?.metadata ?? {}).not.toHaveProperty("pictureDigest");
  });
});

describe("a hostile contact list bundle", () => {
  /** A bundle written by hand: one contact per case, every row otherwise as the packer writes it. */
  async function stageBundle(contacts: Array<Record<string, unknown>>, pictures: unknown): Promise<ManifestEntity> {
    createContact({ id: "seed", displayName: "Seed", kind: "customer" });
    const seed = row("seed")!;
    const list = getOrchestrationDb().prepare("SELECT * FROM contact_lists WHERE id = ?").get(MAIN) as Record<
      string,
      unknown
    >;
    getOrchestrationDb().prepare("DELETE FROM contacts WHERE id = 'seed'").run();
    const rows = contacts.map((fields, index) => ({
      ...seed,
      handle: `h${index}`,
      avatarSource: "operator",
      ...fields,
    }));
    fs.mkdirSync(path.dirname(bundlePath()), { recursive: true });
    fs.writeFileSync(bundlePath(), JSON.stringify({ list, contacts: rows, channels: [], pictures }));
    return {
      type: "contactList",
      id: MAIN,
      name: "Main",
      path: `contactLists/${SEGMENT}/bundle.json`,
      sha256: "",
      bytes: 0,
      deps: [],
      partNumber: 1,
    };
  }

  function stagePicture(contactId: string, bytes: Buffer, ext = ".png"): string {
    const file = path.join(staging, "contactLists", SEGMENT, "pictures", `${contactAvatarKey(contactId)}${ext}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  }

  it("never keeps a reference outside the store, to a web address, or to another contact's picture", async () => {
    moveToTarget();
    // A contact here, in no part of the bundle, with a picture of its own.
    createContactList({ id: "list_other", name: "Other" });
    const bystander = createContact({ id: "bystander", listId: "list_other", displayName: "B", kind: "customer" });
    await setContactAvatarByOperator({ contactId: bystander.id, image: dataUrl(await solid("#dc2626")) });
    const bystanderRef = getContact(bystander.id)!.avatarRef!;
    const bystanderBytes = storedBytes(bystander.id);

    const entity = await stageBundle(
      [
        { id: "c-api", avatarRef: "/api/admin/reset" },
        { id: "c-web", avatarRef: "https://tracker.example/pixel.png" },
        { id: "c-other", avatarRef: bystanderRef },
        { id: "c-traversal", avatarRef: "/__avatars__/shared/../../1p.json" },
        { id: "c-encoded", avatarRef: `/__avatars__/shared/${encodeURIComponent("../contact-x")}` },
        {
          id: "c-digest",
          avatarRef: "/api/x",
          metadata: JSON.stringify({ pictureDigest: "a".repeat(64), notes: "kept" }),
        },
      ],
      [],
    );
    await applyList(entity);

    for (const id of ["c-api", "c-web", "c-other", "c-traversal", "c-encoded", "c-digest"]) {
      expect(row(id), id).toMatchObject({ avatarRef: null, avatarSource: null });
    }
    expect(JSON.parse(row("c-digest")!.metadata as string)).toEqual({ notes: "kept" });
    expect(getContact(bystander.id)?.avatarRef).toBe(bystanderRef);
    expect(storedBytes(bystander.id)?.equals(bystanderBytes!)).toBe(true);
  });

  it("files only a picture of a contact the bundle restores, from a name derived from its id", async () => {
    moveToTarget();
    createContactList({ id: "list_other", name: "Other" });
    const bystander = createContact({ id: "bystander", listId: "list_other", displayName: "B", kind: "customer" });
    await setContactAvatarByOperator({ contactId: bystander.id, image: dataUrl(await solid("#dc2626")) });
    const bystanderBytes = storedBytes(bystander.id);

    // `pictures` names a contact that is not in the bundle, and an id that is a path.
    const entity = await stageBundle([{ id: "c-real", avatarRef: null }], ["bystander", "../../x", 42, null]);
    stagePicture("bystander", await solid("#000000"));
    await applyList(entity);

    expect(storedBytes(bystander.id)?.equals(bystanderBytes!)).toBe(true);
    expect(getContact(bystander.id)?.avatarRef).toContain(contactAvatarKey(bystander.id));
    expect(row("c-real")).toMatchObject({ avatarRef: null });
    expect(findA2aSharedAvatar(contactAvatarKey("c-real"))).toBeNull();
  });

  it("refuses a picture that is not an image, a link, or larger than an upload may be; re-encodes a polyglot", async () => {
    moveToTarget();
    const outside = path.join(scratch, "outside.png");
    fs.writeFileSync(outside, await solid("#123456"));
    const entity = await stageBundle(
      [
        { id: "c-text", avatarRef: null },
        { id: "c-svg", avatarRef: null },
        { id: "c-link", avatarRef: null },
        { id: "c-huge", avatarRef: null },
        { id: "c-bomb", avatarRef: null },
        { id: "c-poly", avatarRef: null },
      ],
      ["c-text", "c-svg", "c-link", "c-huge", "c-bomb", "c-poly"],
    );
    stagePicture("c-text", Buffer.from("just text"));
    stagePicture("c-svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
    fs.symlinkSync(
      outside,
      path.join(staging, "contactLists", SEGMENT, "pictures", `${contactAvatarKey("c-link")}.png`),
    );
    stagePicture("c-huge", Buffer.concat([await solid("#abcdef"), Buffer.alloc(3 * 1024 * 1024)]));
    const bomb = Buffer.from(ONE_PIXEL_PNG);
    // IHDR width and height: 65535x65535, about 17 GB decoded.
    bomb.writeUInt32BE(0xffff, 16);
    bomb.writeUInt32BE(0xffff, 20);
    stagePicture("c-bomb", bomb);
    const payload = Buffer.from("<script>alert(document.cookie)</script>".repeat(500));
    stagePicture("c-poly", Buffer.concat([await solid("#fedcba"), payload]));

    await applyList(entity);

    for (const id of ["c-text", "c-svg", "c-link", "c-huge", "c-bomb"]) {
      expect(row(id), id).toMatchObject({ avatarRef: null, avatarSource: null });
      expect(findA2aSharedAvatar(contactAvatarKey(id)), id).toBeNull();
    }
    const poly = storedBytes("c-poly");
    expect(isWebp(poly)).toBe(true);
    expect(poly?.includes(Buffer.from("<script>"))).toBe(false);
    expect(row("c-poly")?.avatarRef).toContain(contactAvatarKey("c-poly"));
  });

  it("refuses a picture folder that is a link out of the staging dir", async () => {
    moveToTarget();
    const elsewhere = path.join(scratch, "elsewhere");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, `${contactAvatarKey("c-real")}.png`), await solid("#123456"));
    const entity = await stageBundle([{ id: "c-real", avatarRef: null }], ["c-real"]);
    fs.symlinkSync(elsewhere, path.join(staging, "contactLists", SEGMENT, "pictures"));

    await applyList(entity);
    expect(findA2aSharedAvatar(contactAvatarKey("c-real"))).toBeNull();
    expect(row("c-real")).toMatchObject({ avatarRef: null });
  });
});

describe("Engram's card is the target's (review, 2026-10-27)", () => {
  it("survives a Main list restore whatever the bundle's copy says, and nothing else takes its id", async () => {
    // The source, as a crafted backup could hold it: Engram renamed, with a picture.
    const sourceEngram = ensureAgentCard({ agentId: "engram", name: "Not Engram" });
    await setAgentCardPicture({ agentId: "engram", bytes: await solid("#dc2626"), source: "operator" });
    const person = createContact({ displayName: "Bo Example", kind: "team" });
    const entity = await packList();

    moveToTarget();
    const targetEngram = ensureAgentCard({ agentId: "engram", name: "Engram" });
    expect(targetEngram.id).not.toBe(sourceEngram.id);
    await applyList(entity);

    expect(readAgentCardName("engram")).toEqual({ contactId: targetEngram.id, name: "Engram" });
    expect(getContact(targetEngram.id)?.avatarRef).toBeUndefined();
    expect(row(sourceEngram.id)).toBeUndefined();
    // Everything else in the list is restored as usual.
    expect(row(person.id)).toMatchObject({ displayName: "Bo Example" });
  });

  it("keeps it when the bundle came from this same instance, so a row with its id cannot overwrite it", async () => {
    const engram = ensureAgentCard({ agentId: "engram", name: "Engram" });
    const entity = await packList();
    // The backup is restored here after Engram's card was renamed by a crafted bundle edit.
    const bundle = JSON.parse(fs.readFileSync(bundlePath(), "utf8")) as { contacts: Array<Record<string, unknown>> };
    for (const contact of bundle.contacts) {
      if (contact.id === engram.id) {
        contact.displayName = "Hijacked";
      }
    }
    fs.writeFileSync(bundlePath(), JSON.stringify(bundle));
    await applyList(entity);
    expect(readAgentCardName("engram")).toEqual({ contactId: engram.id, name: "Engram" });
  });
});

describe("an agent imported under another id with the Main list", () => {
  async function applyMapped(entity: ManifestEntity, entityIdMap: Record<string, string>): Promise<void> {
    await contactListApplier.apply(entity, {
      stagingDir: staging,
      resolution: "overwrite",
      includeSecrets: false,
      entityIdMap,
    });
  }

  it("has its card under the id it has here, and every other agent keeps its own", async () => {
    const writer = ensureAgentCard({ agentId: "writer", name: "Wren" });
    const editor = ensureAgentCard({ agentId: "editor", name: "Edda" });
    const entity = await packList();

    moveToTarget();
    await applyMapped(entity, { "agent:writer": "scribe", "agent:editor": "editor" });

    expect(readAgentCardName("scribe")).toMatchObject({ contactId: writer.id, name: "Wren" });
    expect(readAgentCardName("writer")).toBeUndefined();
    expect(readAgentCardName("editor")).toMatchObject({ contactId: editor.id, name: "Edda" });
  });

  it("keeps both cards apart when two agents trade ids", async () => {
    ensureAgentCard({ agentId: "writer", name: "Wren" });
    ensureAgentCard({ agentId: "editor", name: "Edda" });
    const entity = await packList();

    moveToTarget();
    await applyMapped(entity, { "agent:writer": "editor", "agent:editor": "writer" });

    expect(readAgentCardName("editor")?.name).toBe("Wren");
    expect(readAgentCardName("writer")?.name).toBe("Edda");
  });

  it("gives the link to the mapped agent when another card of the bundle has that id", async () => {
    ensureAgentCard({ agentId: "writer", name: "Wren" });
    const other = ensureAgentCard({ agentId: "scribe", name: "Other" });
    const entity = await packList();

    moveToTarget();
    await applyMapped(entity, { "agent:writer": "scribe" });

    expect(readAgentCardName("scribe")?.name).toBe("Wren");
    expect(row(other.id)).toMatchObject({ displayName: "Other" });
  });
});

describe("a crafted bundle costs linear time", () => {
  // Review, 2026-10-27: 5,000 copies of one self-merged row held the event
  // loop for 37 s, and 100,000 tombstones for 62 s, through a quadratic walk
  // (`mergedIntoEach` copied an array per row; `ownKeys` hashed every merged
  // id per row). Prove linearity without an absolute wall-clock bound:
  // 1. Exact operation counts (SHA-256 key hashes and input-array reads).
  // 2. Equal-total-work thread-CPU ratio: 1 call at `k * N` rows vs `k` calls
  //    at `N` rows. O(N) does the same total work on both sides (ratio ~1x);
  //    O(N^2) does k times more work on the larger input (ratio -> k).
  const SCALE_FACTOR = 8;
  const SMALL_N = 2_000;
  const LARGE_N = SMALL_N * SCALE_FACTOR;
  const RATIO_ROUNDS = 5;
  const MAX_LINEAR_RATIO = 3.5;

  function countArrayReads<T>(items: readonly T[]): { proxy: readonly T[]; reads: () => number } {
    let count = 0;
    const proxy = new Proxy(items, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          count += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { proxy, reads: () => count };
  }

  function measureThreadCpuUs(fn: () => void): number {
    const before = process.threadCpuUsage();
    fn();
    const after = process.threadCpuUsage();
    return after.user - before.user + (after.system - before.system);
  }

  function medianScaleRatio(
    small: readonly Record<string, unknown>[],
    large: readonly Record<string, unknown>[],
  ): number {
    // Warm up JIT on both sizes before sampling.
    withRestoredContactAvatars(small);
    withRestoredContactAvatars(large);

    const ratios: number[] = [];
    for (let round = 0; round < RATIO_ROUNDS; round += 1) {
      const runSmall = () =>
        measureThreadCpuUs(() => {
          for (let i = 0; i < SCALE_FACTOR; i += 1) {
            withRestoredContactAvatars(small);
          }
        });
      const runLarge = () =>
        measureThreadCpuUs(() => {
          withRestoredContactAvatars(large);
        });

      // Alternate order across rounds so GC or cache drift cannot systematically favor one side.
      let smallUs: number;
      let largeUs: number;
      if (round % 2 === 0) {
        smallUs = runSmall();
        largeUs = runLarge();
      } else {
        largeUs = runLarge();
        smallUs = runSmall();
      }
      ratios.push(largeUs / Math.max(smallUs, 1));
    }
    ratios.sort((a, b) => a - b);
    return ratios[Math.floor(ratios.length / 2)];
  }

  it("hashes each unique id once, scans input linearly, and scales linearly for repeated self-merged rows and tombstones", () => {
    const otherRef = `/__avatars__/shared/${contactAvatarKey("other")}`;

    const repeated = Array.from({ length: LARGE_N }, () => ({ id: "x", mergedInto: "x", avatarRef: otherRef }));
    const repeatedProxy = countArrayReads(repeated);
    contactAvatarKeyCalls.count = 0;
    const repeatedRows = withRestoredContactAvatars(repeatedProxy.proxy);
    expect(repeatedRows).toHaveLength(LARGE_N);
    expect(repeatedRows.every((entry) => entry.avatarRef === null)).toBe(true);
    // Deduplicated: 16,000 copies of "x" hash "x" exactly once, and read the input in O(N) passes.
    expect(contactAvatarKeyCalls.count).toBe(1);
    expect(repeatedProxy.reads()).toBeLessThanOrEqual(LARGE_N * 4);

    const tombstones = [
      { id: "kept", avatarRef: otherRef },
      ...Array.from({ length: LARGE_N }, (_, index) => ({ id: `t${index}`, mergedInto: "kept", avatarRef: otherRef })),
    ];
    const tombstonesProxy = countArrayReads(tombstones);
    contactAvatarKeyCalls.count = 0;
    const tombstoneRows = withRestoredContactAvatars(tombstonesProxy.proxy);
    expect(tombstoneRows).toHaveLength(LARGE_N + 1);
    expect(tombstoneRows.every((entry) => entry.avatarRef === null)).toBe(true);
    // One hash per unique contact row, never hashing merged ids per row.
    expect(contactAvatarKeyCalls.count).toBe(LARGE_N + 1);
    expect(tombstonesProxy.reads()).toBeLessThanOrEqual((LARGE_N + 1) * 4);

    // Equal-total-work thread-CPU ratio: catches internal O(N^2) work (such as copying a merged-ids array per row).
    const smallRepeated = Array.from({ length: SMALL_N }, () => ({ id: "x", mergedInto: "x", avatarRef: otherRef }));
    const repeatedRatio = medianScaleRatio(smallRepeated, repeated);
    expect(
      repeatedRatio,
      `repeated self-merged rows scale ratio ${repeatedRatio.toFixed(2)}x exceeded ${MAX_LINEAR_RATIO}x (${SMALL_N} vs ${LARGE_N})`,
    ).toBeLessThan(MAX_LINEAR_RATIO);

    const smallTombstones = [
      { id: "kept", avatarRef: otherRef },
      ...Array.from({ length: SMALL_N }, (_, index) => ({ id: `t${index}`, mergedInto: "kept", avatarRef: otherRef })),
    ];
    const tombstonesRatio = medianScaleRatio(smallTombstones, tombstones);
    expect(
      tombstonesRatio,
      `tombstones scale ratio ${tombstonesRatio.toFixed(2)}x exceeded ${MAX_LINEAR_RATIO}x (${SMALL_N} vs ${LARGE_N})`,
    ).toBeLessThan(MAX_LINEAR_RATIO);
  });

  it("counts a repeated id once and a self-merge as not merged, so neither claims another's picture", async () => {
    await writeA2aSharedAvatar({
      key: contactAvatarKey("owner"),
      bytes: ONE_PIXEL_PNG,
      type: { contentType: "image/png", ext: ".png" },
    });
    const ownerRef = `/__avatars__/shared/${contactAvatarKey("owner")}`;
    const rows = withRestoredContactAvatars([
      { id: "owner", avatarRef: ownerRef, avatarSource: "operator" },
      // A second row with the owner's id, and one claiming to be merged into itself.
      { id: "owner", mergedInto: "thief", avatarRef: ownerRef, avatarSource: "operator" },
      { id: "thief", mergedInto: "thief", avatarRef: ownerRef, avatarSource: "operator" },
    ]);
    expect(rows.map((entry) => entry.avatarRef)).toEqual([ownerRef, ownerRef, null]);
  });
});

describe("contacts in no list, restored by the instance part", () => {
  it("keep their own picture only when it is here; a cache picture and anything else is cleared", async () => {
    await writeA2aSharedAvatar({
      key: contactAvatarKey("here"),
      bytes: ONE_PIXEL_PNG,
      type: { contentType: "image/png", ext: ".png" },
    });
    const rows = withRestoredContactAvatars([
      { id: "here", avatarRef: `/__avatars__/shared/${contactAvatarKey("here")}?v=1`, avatarSource: "operator" },
      { id: "gone", avatarRef: `/__avatars__/shared/${contactAvatarKey("gone")}`, avatarSource: "operator" },
      { id: "theirs", avatarRef: `/__avatars__/shared/${contactAvatarKey("here")}`, avatarSource: "operator" },
      { id: "peer", avatarRef: "/__avatars__/shared/peer-abc", avatarSource: "peer" },
      { id: "api", avatarRef: "/api/admin/reset", avatarSource: "operator" },
      { id: "none" },
    ]);
    expect(rows.map((entry) => [entry.id, entry.avatarRef, entry.avatarSource])).toEqual([
      ["here", `/__avatars__/shared/${contactAvatarKey("here")}?v=1`, "operator"],
      ["gone", null, null],
      ["theirs", null, null],
      ["peer", null, null],
      ["api", null, null],
      ["none", null, null],
    ]);
  });
});

describe("migrations after a restore", () => {
  const log = { info: () => undefined, warn: () => undefined };

  beforeEach(() => {
    closePlayerOneDb();
    claimGatewayProcessOwnership();
  });

  afterEach(() => {
    delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
    closePlayerOneDb();
  });

  function facesMigration(workspace: string) {
    const config = {
      agents: { list: [{ id: "writer", workspace, identity: { emoji: "✍️", avatar: "avatar.webp" } }] },
    } as unknown as PlayerOneConfig;
    return createAgentCardFacesMigration({ loadConfig: () => config, avatarAssetsDir: () => scratch });
  }

  async function boot(migration: ReturnType<typeof facesMigration>) {
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log });
    return runPlayerOneMigrations({ migrations: [migration], log, prepared });
  }

  it("a re-run of the faces migration (its marker cleared for an older source) keeps the restored picture", async () => {
    const card = ensureAgentCard({ agentId: "writer", name: "Wren" });
    await setAgentCardPicture({ agentId: "writer", bytes: await solid("#4f46e5"), source: "operator" });
    const entity = await packList();

    moveToTarget();
    await applyList(entity);
    const restoredRef = getContact(card.id)?.avatarRef;
    const restoredBytes = storedBytes(card.id);
    // The restored workspace still holds the older build's file, a different picture.
    const workspace = path.join(scratch, "target", "workspaces", "writer");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "avatar.webp"), await solid("#dc2626"));

    await boot(facesMigration(workspace));

    expect(getContact(card.id)?.avatarRef).toBe(restoredRef);
    expect(storedBytes(card.id)?.equals(restoredBytes!)).toBe(true);
  });

  it("a card whose picture did not travel (an older backup) gets its workspace picture from that re-run", async () => {
    const card = ensureAgentCard({ agentId: "writer", name: "Wren" });
    await setAgentCardPicture({ agentId: "writer", bytes: await solid("#4f46e5"), source: "operator" });
    const entity = await packList();
    fs.rmSync(path.join(staging, "contactLists", SEGMENT, "pictures"), { recursive: true });

    moveToTarget();
    await applyList(entity);
    expect(getContact(card.id)?.avatarRef).toBeUndefined();
    const workspace = path.join(scratch, "target", "workspaces", "writer");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "avatar.webp"), await solid("#dc2626"));

    await boot(facesMigration(workspace));

    expect(getContact(card.id)?.avatarRef).toContain(contactAvatarKey(card.id));
    expect(storedBytes(card.id)).not.toBeNull();
  });
});
