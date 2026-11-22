/**
 * The operator's own picture of a contact, and the size it is kept at. The
 * operator's photo (the operator card is a contact) is named to every peer and
 * every share member and served without sign-in at `/__avatars__/shared/<key>`,
 * so a contact's picture stays at the peer size however big it was sent; only
 * an agent's own picture is kept at full size (security review of 94f637b130,
 * M1). Real store, in-memory orchestration database, temporary state dir, real
 * sharp.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { findA2aSharedAvatar } from "../../a2a/profile/avatar-store.js";
import { PEER_PICTURE_MAX_EDGE } from "../../agents/avatar-sizes.js";
import { contactAvatarKey } from "./contact-avatar-key.js";
import { setContactAvatarByOperator } from "./contact-avatar.js";
import { createContact } from "./contacts.js";

useAgentCardStoreForTests();

let stateDir: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "contact-avatar-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function dataUrlOf(width: number, height: number): Promise<string> {
  const sharp = (await import("sharp")).default;
  const png = await sharp({ create: { width, height, channels: 3, background: "#4f46e5" } })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

async function keptSize(contactId: string): Promise<{ format?: string; edge: number }> {
  const sharp = (await import("sharp")).default;
  const kept = findA2aSharedAvatar(contactAvatarKey(contactId));
  expect(kept, "no picture was kept").toBeTruthy();
  const meta = await sharp(fs.readFileSync(kept!.filePath)).metadata();
  return { format: meta.format, edge: Math.max(meta.width ?? 0, meta.height ?? 0) };
}

describe("a contact's picture, set by the operator", () => {
  it("is kept at the peer size, since the operator's own is handed to every peer", async () => {
    const contact = createContact({ displayName: "Sam", kind: "customer" });

    const result = await setContactAvatarByOperator({ contactId: contact.id, image: await dataUrlOf(2000, 2000) });

    expect(result.ok).toBe(true);
    expect(await keptSize(contact.id)).toEqual({ format: "webp", edge: PEER_PICTURE_MAX_EDGE });
  });

  it("is never enlarged: a small picture stays the size it was", async () => {
    const contact = createContact({ displayName: "Sam", kind: "customer" });

    await setContactAvatarByOperator({ contactId: contact.id, image: await dataUrlOf(120, 80) });

    expect(await keptSize(contact.id)).toEqual({ format: "webp", edge: 120 });
  });
});
