/**
 * An agent's picture is the file under its contact card's own key, and
 * nothing else (operator ruling, 2026-10-27): not a workspace file the
 * registration names, not another contact's picture a forged reference points
 * at. Real store, in-memory orchestration database, temporary state dir.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import { a2aSharedAvatarPath, type A2aSharedAvatarType, writeA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../a2a/profile/picture-encode.js";
import { encodeAvatarWebp } from "../branding/transcode.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { createContact, setAgentCardAvatarRef } from "../flowdown/runtime/contacts.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { resolveAgentAvatar, resolveAgentAvatarFile, resolveAgentAvatarRef } from "./identity-avatar.js";

useAgentCardStoreForTests();

let stateDir: string;
let previousStateDir: string | undefined;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-avatar-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterEach(async () => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await fs.rm(stateDir, { recursive: true, force: true });
});

async function picture(): Promise<{ bytes: Buffer; type: A2aSharedAvatarType }> {
  const encoded = await encodeA2aSharedPicture(await encodeAvatarWebp(Buffer.from(SVG), 64));
  if (!encoded.ok) {
    throw new Error("fixture picture did not encode");
  }
  return { bytes: encoded.picture.bytes, type: encoded.picture.type };
}

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#c33"/></svg>';

/** File a picture under `key` and point the card at it, as the writer does. */
async function fileUnder(contactId: string, key: string): Promise<string> {
  const stored = await writeA2aSharedAvatar({ key, ...(await picture()) });
  if (!stored) {
    throw new Error("not stored");
  }
  const ref = a2aSharedAvatarPath(key, stored.modifiedMs);
  getOrchestrationDb()
    .prepare("UPDATE contacts SET avatarRef = ?, avatarSource = 'platform' WHERE id = ?")
    .run(ref, contactId);
  return ref;
}

describe("an agent's picture", () => {
  it("is the file under its card's own key", async () => {
    const card = ensureAgentCard({ agentId: "main", name: "Tester" });
    const ref = await fileUnder(card.id, contactAvatarKey(card.id));

    const resolved = resolveAgentAvatar("main");
    expect(resolved.kind).toBe("local");
    expect(resolveAgentAvatarFile("main")).toContain(contactAvatarKey(card.id));
    expect(resolveAgentAvatarRef("main")).toBe(ref);
  });

  it("is none for an agent with no card, or a card with no picture", () => {
    expect(resolveAgentAvatar("ghost")).toEqual({ kind: "none", reason: "no_card" });
    ensureAgentCard({ agentId: "main", name: "Tester" });
    expect(resolveAgentAvatar("main")).toEqual({ kind: "none", reason: "no_picture" });
    expect(resolveAgentAvatarRef("main")).toBeUndefined();
  });

  it("is never a workspace file, whatever an older registration named", async () => {
    ensureAgentCard({ agentId: "main", name: "Tester" });
    const workspace = path.join(stateDir, "workspace-main");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, "avatar.webp"), await encodeAvatarWebp(Buffer.from(SVG), 64));

    expect(resolveAgentAvatarFile("main")).toBeNull();
  });

  it("is never another contact's picture, even when the card's reference is forged to point at it", async () => {
    const card = ensureAgentCard({ agentId: "main", name: "Tester" });
    const other = createContact({ displayName: "Somebody", kind: "external" });
    // Straight into the row, as a restored bundle or a hand edit could.
    await fileUnder(card.id, contactAvatarKey(other.id));

    expect(resolveAgentAvatar("main")).toEqual({ kind: "none", reason: "no_picture" });
    expect(resolveAgentAvatarRef("main")).toBeUndefined();
  });

  it("is none, not an error, when the card names a file the store no longer has", async () => {
    const card = ensureAgentCard({ agentId: "main", name: "Tester" });
    const key = contactAvatarKey(card.id);
    expect(
      setAgentCardAvatarRef(card.id, { avatarRef: a2aSharedAvatarPath(key, 1), source: "platform" }),
    ).not.toBeNull();

    expect(resolveAgentAvatar("main")).toEqual({ kind: "none", reason: "missing" });
  });
});
