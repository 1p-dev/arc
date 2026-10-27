/**
 * An agent's picture on its contact card (operator ruling, 2026-10-27): always
 * re-encoded on the way in, kept under the card's own key, filed with who
 * chose it, and gone with the card. A built-in picture follows its asset and
 * never over the operator's choice. Real store, in-memory orchestration
 * database, temporary state dir, real sharp.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { findA2aSharedAvatar } from "../../a2a/profile/avatar-store.js";
import { registerContactsGateway } from "../../gateway/player-one-registrations/runtime/contactsGateway.js";
import { agentPictureDigest, readAgentCardName } from "./agent-card-names.js";
import { setAgentCardPicture, syncBuiltinAgentCardPicture } from "./agent-card-picture.js";
import { deleteAgentCard, ensureAgentCard } from "./agent-card.js";
import { contactAvatarKey } from "./contact-avatar-key.js";
import { setContactAvatarByOperator } from "./contact-avatar.js";
import { getContact } from "./contacts.js";

useAgentCardStoreForTests();

let stateDir: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-card-picture-"));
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

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function solid(colour: string, size = 300): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return await sharp({ create: { width: size, height: size, channels: 3, background: colour } })
    .png()
    .toBuffer();
}

function storedBytes(agentId: string): Buffer | null {
  const contactId = readAgentCardName(agentId)?.contactId;
  const found = contactId ? findA2aSharedAvatar(contactAvatarKey(contactId)) : null;
  return found ? fs.readFileSync(found.filePath) : null;
}

function isPng(bytes: Buffer | null): boolean {
  return Boolean(bytes) && bytes!.subarray(0, 8).equals(ONE_PIXEL_PNG.subarray(0, 8));
}

describe("setting an agent's picture", () => {
  it("re-encodes it to a bounded PNG under the card's own key, and the card names it", async () => {
    const card = ensureAgentCard({ agentId: "main", name: "Tester" });
    const big = await solid("#4f46e5", 600);

    const result = await setAgentCardPicture({ agentId: "main", bytes: big, source: "operator" });

    expect(result.ok).toBe(true);
    const sharp = (await import("sharp")).default;
    const stored = storedBytes("main");
    expect(isPng(stored)).toBe(true);
    expect((await sharp(stored!).metadata()).width).toBe(250);
    expect(getContact(card.id)).toMatchObject({
      avatarSource: "operator",
      avatarRef: result.ok ? result.avatarRef : "",
      metadata: { pictureDigest: agentPictureDigest(big) },
    });
    expect(result.ok && result.avatarRef).toMatch(new RegExp(`^/__avatars__/shared/${contactAvatarKey(card.id)}\\?v=`));
  });

  it("drops the payload of a polyglot: only the re-encoded picture is kept", async () => {
    ensureAgentCard({ agentId: "main", name: "Tester" });
    const payload = Buffer.from("<script>alert(document.cookie)</script>".repeat(2000));
    const polyglot = Buffer.concat([ONE_PIXEL_PNG, payload]);

    const result = await setAgentCardPicture({ agentId: "main", bytes: polyglot, source: "operator" });

    expect(result.ok).toBe(true);
    const stored = storedBytes("main");
    expect(isPng(stored)).toBe(true);
    expect(stored!.includes(Buffer.from("<script>"))).toBe(false);
    expect(stored!.length).toBeLessThan(polyglot.length / 10);
  });

  it("keeps nothing of a decompression bomb, and leaves the card without a picture", async () => {
    ensureAgentCard({ agentId: "main", name: "Tester" });
    const bomb = Buffer.from(ONE_PIXEL_PNG);
    // IHDR width and height, big-endian: 65535x65535, about 17 GB decoded.
    bomb.writeUInt32BE(0xffff, 16);
    bomb.writeUInt32BE(0xffff, 20);

    const result = await setAgentCardPicture({ agentId: "main", bytes: bomb, source: "operator" });

    expect(result).toMatchObject({ ok: false, error: "not_an_image" });
    expect(storedBytes("main")).toBeNull();
    expect(readAgentCardName("main")?.avatarRef).toBeUndefined();
  });

  it("refuses an SVG and anything that is not a raster picture", async () => {
    ensureAgentCard({ agentId: "main", name: "Tester" });
    for (const bytes of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from("just text")]) {
      expect(await setAgentCardPicture({ agentId: "main", bytes, source: "operator" })).toMatchObject({
        ok: false,
        error: "not_an_image",
      });
    }
  });

  it("never replaces the operator's choice when asked not to", async () => {
    ensureAgentCard({ agentId: "main", name: "Tester" });
    await setAgentCardPicture({ agentId: "main", bytes: await solid("#111111"), source: "operator" });
    const before = storedBytes("main");

    const result = await setAgentCardPicture({
      agentId: "main",
      bytes: await solid("#eeeeee"),
      source: "platform",
      unlessOperator: true,
    });

    expect(result).toMatchObject({ ok: false, error: "kept_operator" });
    expect(storedBytes("main")).toEqual(before);
    expect(getContact(readAgentCardName("main")?.contactId ?? "")?.avatarSource).toBe("operator");
  });
});

describe("a built-in agent's picture follows its asset", () => {
  it("is set from the asset, then costs nothing while the asset is unchanged", async () => {
    ensureAgentCard({ agentId: "engram", name: "Engram" });
    const asset = await solid("#0f766e");

    expect(await syncBuiltinAgentCardPicture({ agentId: "engram", asset })).toBe("set");
    const first = findA2aSharedAvatar(contactAvatarKey(readAgentCardName("engram")?.contactId ?? ""));
    expect(getContact(readAgentCardName("engram")?.contactId ?? "")).toMatchObject({
      avatarSource: "platform",
      metadata: { pictureDigest: agentPictureDigest(asset) },
    });

    expect(await syncBuiltinAgentCardPicture({ agentId: "engram", asset })).toBe("unchanged");
    const second = findA2aSharedAvatar(contactAvatarKey(readAgentCardName("engram")?.contactId ?? ""));
    // No re-encode, no rewrite: the file is the one the first pass wrote.
    expect(second?.modifiedMs).toBe(first?.modifiedMs);
  });

  it("replaces the platform's picture when the asset changes", async () => {
    ensureAgentCard({ agentId: "engram", name: "Engram" });
    await syncBuiltinAgentCardPicture({ agentId: "engram", asset: await solid("#0f766e") });
    const updated = await solid("#b91c1c");

    expect(await syncBuiltinAgentCardPicture({ agentId: "engram", asset: updated })).toBe("set");
    expect(getContact(readAgentCardName("engram")?.contactId ?? "")?.metadata).toMatchObject({
      pictureDigest: agentPictureDigest(updated),
    });
  });

  it("never replaces a picture the operator chose, whatever the asset does", async () => {
    const card = ensureAgentCard({ agentId: "engram", name: "Engram" });
    await syncBuiltinAgentCardPicture({ agentId: "engram", asset: await solid("#0f766e") });
    const chosen = await setContactAvatarByOperator({
      contactId: card.id,
      image: `data:image/png;base64,${(await solid("#facc15")).toString("base64")}`,
    });
    expect(chosen.ok).toBe(true);
    const before = storedBytes("engram");

    expect(await syncBuiltinAgentCardPicture({ agentId: "engram", asset: await solid("#b91c1c") })).toBe(
      "kept_operator",
    );
    expect(storedBytes("engram")).toEqual(before);
    expect(getContact(card.id)?.avatarSource).toBe("operator");
  });
});

type Handler = (ctx: {
  params: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

async function rpc(method: string, params: unknown) {
  const handlers = new Map<string, Handler>();
  registerContactsGateway({
    registerGatewayMethod: (name: string, handler: Handler) => handlers.set(name, handler),
    logger: { warn: () => undefined, info: () => undefined },
  } as never);
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handlers.get(method)?.({ params, respond: (ok, data) => (result = { ok, data }) });
  return result;
}

describe("the picture's file", () => {
  it("goes with the agent's card, whoever chose it", async () => {
    ensureAgentCard({ agentId: "helper", name: "Helen" });
    await setAgentCardPicture({ agentId: "helper", bytes: await solid("#4f46e5"), source: "platform" });
    const key = contactAvatarKey(readAgentCardName("helper")?.contactId ?? "");
    expect(findA2aSharedAvatar(key)).not.toBeNull();

    expect(deleteAgentCard("helper")).toBe(true);
    await expect.poll(() => findA2aSharedAvatar(key)).toBeNull();
  });

  it("is not deleted by the operator's Remove when it is the platform's, which the card keeps", async () => {
    const card = ensureAgentCard({ agentId: "helper", name: "Helen" });
    await setAgentCardPicture({ agentId: "helper", bytes: await solid("#4f46e5"), source: "platform" });

    await rpc("contacts.avatar.remove", { id: card.id });

    expect(getContact(card.id)?.avatarSource).toBe("platform");
    expect(storedBytes("helper")).not.toBeNull();
  });

  it("is the operator's to replace on the Contacts page, on an agent's card too", async () => {
    const card = ensureAgentCard({ agentId: "helper", name: "Helen" });
    await setAgentCardPicture({ agentId: "helper", bytes: await solid("#4f46e5"), source: "platform" });

    const set = await rpc("contacts.avatar.set", {
      id: card.id,
      image: `data:image/png;base64,${(await solid("#facc15")).toString("base64")}`,
    });

    expect(set?.ok).toBe(true);
    expect(getContact(card.id)?.avatarSource).toBe("operator");
    expect(readAgentCardName("helper")?.avatarRef).toBe(getContact(card.id)?.avatarRef);
  });
});
