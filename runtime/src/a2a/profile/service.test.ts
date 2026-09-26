/**
 * The order a pairing imports a profile in, which is the whole of this file.
 *
 * WHAT IT GUARDS, AND WHY NOTHING ELSE COULD. `registerImportedAgent` writes
 * the agent's config entry from the publication it is handed, and for a while
 * the profile refresh ran AFTER it -- so a freshly imported agent sat in the
 * roster under `hostAgentId`, the name its owning operator uses privately,
 * which is the one name the operator's ruling of 2026-09-20 says a share must
 * never show. Every test passed: the Connections card reads the publication
 * ROW, which the refresh did update, and only the roster reads the config
 * entry. So the assertion has to be on `agents.list` and on nothing else.
 *
 * Through the real collaborators: a real card server on loopback, the real
 * outbound guard, the real store, the real config writer.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAgentEntries } from "../../commands/agents.config.js";
import { loadConfig } from "../../config/config.js";
import { clearConfigCache } from "../../config/io.js";
import { resetDomainEventBusForTests, subscribeDomainEvents } from "../../infra/domain-events/bus.js";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { createA2aTestKeys } from "../a2a.test-helpers.js";
import { a2aProtocolUrl } from "../pairing/peer-client.js";
import { registerImportedAgent } from "../pairing/register-imported.js";
import { mintA2aShareToken } from "../share-token.js";
import { createA2aGrant } from "../store/grants.js";
import { getA2aPeer, upsertA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent, upsertA2aPublishedAgent } from "../store/publications.js";
import { findA2aSharedAvatar, readA2aSharedAvatarVersion, writeA2aSharedAvatar } from "./avatar-store.js";
import { importA2aShareProfileBeforeRegistration, refreshImportedA2aProfile } from "./service.js";
import { A2A_NEUTRAL_SHARE_NAME } from "./share-profile.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

/** A different real picture, for a peer that changed its face. */
const TWO_PIXEL_RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=",
  "base64",
);

/** What the peer's card endpoint answers. Set per case. */
let card: unknown = { v: 1, displayName: "Rae", description: "Reads long documents.", picture: true };
let reachable = true;
/** The picture the peer serves, and how many times it was asked for it. */
let pictureBytes: Buffer = ONE_PIXEL_PNG;
let pictureRequests = 0;

let server: http.Server;
let origin: string;
let env: A2aTestEnvironment;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (!reachable) {
      res.writeHead(503).end();
      return;
    }
    if ((req.url ?? "").endsWith("/picture")) {
      pictureRequests += 1;
      res.writeHead(200, { "content-type": "image/png", "content-length": pictureBytes.length });
      res.end(pictureBytes);
      return;
    }
    const body = Buffer.from(JSON.stringify(card), "utf8");
    res.writeHead(200, { "content-type": "application/json", "content-length": body.length });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the peer card server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  card = { v: 1, displayName: "Rae", description: "Reads long documents.", picture: true };
  reachable = true;
  pictureBytes = ONE_PIXEL_PNG;
  pictureRequests = 0;
  env = createA2aTestEnvironment("a2a-profile-service-");
});

afterEach(() => {
  env.dispose();
});

/** A peer's publication, as the requester's row looks after a pairing starts. */
async function peerPublication(): Promise<{ publicationId: string; grantId: string; shareToken: string }> {
  const keys = createA2aTestKeys();
  const peer = await upsertA2aPeer({ publicKey: keys.publicKey, label: "acme" });
  const shareToken = mintA2aShareToken();
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: "internal-research-bot",
    // The PROTOCOL endpoint, which is what the origin is read back off.
    cardUrl: a2aProtocolUrl({ origin, hostAgentId: "internal-research-bot" }),
    shareToken,
  });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: "peer_self",
    publicationId: publication.publicationId,
    state: "active",
  });
  return { publicationId: publication.publicationId, grantId: grant.grantId, shareToken };
}

/** The claim's two steps, in the order `claimOutgoingPairingRequest` runs them. */
async function importLikeAClaim(): Promise<string> {
  const { publicationId, grantId } = await peerPublication();
  const before = loadConfig();
  const publication = getA2aPublishedAgent(publicationId);
  if (!publication) {
    throw new Error("the fixture's publication is missing");
  }
  const peer = getA2aPeer(publication.hostPeerId);
  if (!peer) {
    throw new Error("the fixture's peer is missing");
  }
  expect(listAgentEntries(before)).toHaveLength(0);

  const imported = await importA2aShareProfileBeforeRegistration({ publication });
  const named = imported.ok ? imported.publication : publication;
  const registered = await registerImportedAgent({ grantId, peer, publication: named });
  if (imported.ok && imported.picture) {
    await writeA2aSharedAvatar({
      key: registered.registration.localAgentId,
      bytes: imported.picture.bytes,
      type: imported.picture.type,
      ...(imported.picture.version ? { version: imported.picture.version } : {}),
    });
  }
  clearConfigCache();
  return registered.registration.localAgentId;
}

describe("importing a profile at the moment a pairing registers", () => {
  it("puts the SHARE name on the roster entry, never the host's own agent id", async () => {
    const localAgentId = await importLikeAClaim();
    const entry = listAgentEntries(loadConfig()).find((agent) => agent.id === localAgentId);
    expect(entry, "the import registered no agent").toBeTruthy();
    // THE ASSERTION THE DEFECT SURVIVED. The row said "Rae" while this said
    // "internal-research-bot", because only this is read by the roster.
    expect(entry?.name).toBe("Rae");
    expect(entry?.name).not.toContain("internal-research-bot");
    // And the local id is derived from the share name too, so the agent a
    // person addresses is not named after somebody else's internals.
    expect(localAgentId).not.toContain("internal-research-bot");
  });

  it("keeps the picture under the local id the registration minted", async () => {
    const localAgentId = await importLikeAClaim();
    // The picture cannot land in the same step as the words: the key does not
    // exist until the registration mints it, which is why the bytes come back
    // on the result instead.
    const stored = findA2aSharedAvatar(localAgentId);
    expect(stored?.contentType).toBe("image/png");
    expect(path.basename(stored?.filePath ?? "")).toBe(`${localAgentId}.png`);
    // The bytes on disk are the RE-ENCODE, not what the peer sent: a signature
    // check says nothing about the rest of a file, so the transform is what
    // makes them safe to keep.
    const bytes = fs.readFileSync(stored?.filePath ?? "");
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(bytes).not.toEqual(ONE_PIXEL_PNG);
  });

  it("registers under the NEUTRAL name when the other installation cannot be read", async () => {
    // A peer that cannot be reached must still produce an import a person
    // approved -- and it must not fall back to the host's internal id, which is
    // what it did until this case was written. The name is fixed afterwards by
    // section 04's refresh; the local agent id derived from it is minted once
    // and never recomputed, so the fallback has to be right the first time.
    reachable = false;
    const localAgentId = await importLikeAClaim();
    const entry = listAgentEntries(loadConfig()).find((agent) => agent.id === localAgentId);
    expect(entry, "a peer that could not be read blocked the import").toBeTruthy();
    expect(entry?.name).toBe(A2A_NEUTRAL_SHARE_NAME);
    expect(entry?.name).not.toContain("internal-research-bot");
    expect(localAgentId).not.toContain("internal-research-bot");
    expect(findA2aSharedAvatar(localAgentId)).toBeNull();
  });

  it("refreshes an imported agent afterwards, which is what section 04's button calls", async () => {
    const localAgentId = await importLikeAClaim();
    card = { v: 1, displayName: "Rae the second", picture: false };
    const refreshed = await refreshImportedA2aProfile({ localAgentId });
    expect(refreshed).toMatchObject({ ok: true });
    expect(refreshed.ok && refreshed.card.displayName).toBe("Rae the second");
    expect(refreshed.ok && refreshed.publication.displayName).toBe("Rae the second");
    // The other side took its picture down, so ours goes with it rather than
    // sitting there as a face its operator has withdrawn.
    expect(findA2aSharedAvatar(localAgentId)).toBeNull();
  });

  it("says so rather than throwing when the roster row is not one of ours", async () => {
    expect(await refreshImportedA2aProfile({ localAgentId: "no-such-agent" })).toEqual({
      ok: false,
      reason: "not_imported",
    });
  });
});

describe("refreshing an imported agent's picture", () => {
  const V1 = "version-one-0123456789";
  const V2 = "version-two-0123456789";

  /** An imported agent whose copy was stored with the card's version V1. */
  async function importedWithVersion(): Promise<string> {
    card = { v: 1, displayName: "Rae", picture: true, pictureVersion: V1 };
    const localAgentId = await importLikeAClaim();
    return localAgentId;
  }

  it("stores the card's version with the copy a pairing imports", async () => {
    const localAgentId = await importedWithVersion();
    expect(findA2aSharedAvatar(localAgentId)).not.toBeNull();
    expect(readA2aSharedAvatarVersion(localAgentId)).toBe(V1);
  });

  it("fetches no picture while the card names the version it keeps", async () => {
    const localAgentId = await importedWithVersion();
    const before = findA2aSharedAvatar(localAgentId);
    pictureRequests = 0;

    const refreshed = await refreshImportedA2aProfile({ localAgentId });
    expect(refreshed.ok && refreshed.card).toMatchObject({ fetched: true });
    expect(refreshed.ok && refreshed.card.avatarPath).toMatch(new RegExp(`^/__avatars__/shared/${localAgentId}\\?v=`));
    expect(pictureRequests, "an unchanged picture was fetched again").toBe(0);
    expect(findA2aSharedAvatar(localAgentId)?.modifiedMs).toBe(before?.modifiedMs);
  });

  it("replaces the copy once when the card names a new version", async () => {
    const localAgentId = await importedWithVersion();
    pictureRequests = 0;
    pictureBytes = TWO_PIXEL_RED_PNG;
    card = { v: 1, displayName: "Rae", picture: true, pictureVersion: V2 };

    await refreshImportedA2aProfile({ localAgentId });
    expect(pictureRequests).toBe(1);
    expect(readA2aSharedAvatarVersion(localAgentId)).toBe(V2);

    await refreshImportedA2aProfile({ localAgentId });
    expect(pictureRequests, "the new version was fetched twice").toBe(1);
  });

  it("fetches every time from an older instance that names no version, as before", async () => {
    const localAgentId = await importLikeAClaim();
    pictureRequests = 0;
    await refreshImportedA2aProfile({ localAgentId });
    await refreshImportedA2aProfile({ localAgentId });
    expect(pictureRequests).toBe(2);
    expect(readA2aSharedAvatarVersion(localAgentId)).toBeNull();
  });
});

describe("telling the roster about a refresh", () => {
  // Through the REAL publisher and bus, as `pairing/roster-events.test.ts` does:
  // a spy on the module would prove the call was made, not that a page could
  // ever receive it.
  const V1 = "version-one-0123456789";
  const V2 = "version-two-0123456789";
  let received: DomainEvent[] = [];
  let unsubscribe: (() => void) | null = null;

  beforeEach(() => {
    resetDomainEventBusForTests();
    received = [];
    unsubscribe = subscribeDomainEvents((event) => {
      received.push(event);
    });
  });

  afterEach(() => {
    unsubscribe?.();
    unsubscribe = null;
    resetDomainEventBusForTests();
  });

  function rosterEvents(): DomainEvent[] {
    return received.filter((event) => event.type === "agents.updated");
  }

  /** An imported agent named Rae, whose picture was kept at V1. Its own arrival is not counted. */
  async function importedRae(): Promise<string> {
    card = { v: 1, displayName: "Rae", picture: true, pictureVersion: V1 };
    const localAgentId = await importLikeAClaim();
    received = [];
    return localAgentId;
  }

  it("announces a new picture under the same name, once", async () => {
    const localAgentId = await importedRae();
    pictureBytes = TWO_PIXEL_RED_PNG;
    card = { v: 1, displayName: "Rae", picture: true, pictureVersion: V2 };

    const refreshed = await refreshImportedA2aProfile({ localAgentId });

    expect(refreshed.ok && refreshed.card.fetched).toBe(true);
    expect(readA2aSharedAvatarVersion(localAgentId)).toBe(V2);
    expect(rosterEvents()).toHaveLength(1);
    expect(rosterEvents()[0]).toMatchObject({
      type: "agents.updated",
      scopeKey: "agents",
      entityType: "agents",
      entityId: "all",
      payload: { action: "a2a_import_refreshed", agentId: localAgentId },
    });
  });

  it("announces a picture the other side took down, once", async () => {
    const localAgentId = await importedRae();
    card = { v: 1, displayName: "Rae", picture: false };

    await refreshImportedA2aProfile({ localAgentId });

    expect(findA2aSharedAvatar(localAgentId)).toBeNull();
    expect(rosterEvents()).toHaveLength(1);
    expect(rosterEvents()[0]).toMatchObject({ payload: { action: "a2a_import_refreshed", agentId: localAgentId } });
  });

  it("says nothing when neither the name nor the picture changed", async () => {
    // The control for the two above: a refresh that fetched the same card must
    // not make every open page read the roster again.
    const localAgentId = await importedRae();

    const refreshed = await refreshImportedA2aProfile({ localAgentId });

    expect(refreshed.ok && refreshed.card.fetched).toBe(true);
    expect(rosterEvents()).toHaveLength(0);
  });

  it("announces a new name and a new picture together as one change, not two", async () => {
    const localAgentId = await importedRae();
    pictureBytes = TWO_PIXEL_RED_PNG;
    card = { v: 1, displayName: "Rae the second", picture: true, pictureVersion: V2 };

    await refreshImportedA2aProfile({ localAgentId });

    expect(rosterEvents()).toHaveLength(1);
  });

  it("says nothing when the other installation could not be reached, which changes nothing here", async () => {
    const localAgentId = await importedRae();
    reachable = false;

    const refreshed = await refreshImportedA2aProfile({ localAgentId });

    expect(refreshed.ok && refreshed.card.fetched).toBe(false);
    expect(findA2aSharedAvatar(localAgentId)).not.toBeNull();
    expect(rosterEvents()).toHaveLength(0);
  });
});
