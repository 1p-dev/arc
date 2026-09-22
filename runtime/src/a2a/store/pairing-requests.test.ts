import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import {
  chargeFailedA2aPairingAttempt,
  consumeA2aPairingRequest,
  readA2aPairingRequestCode,
  recordA2aPairingRequesterProof,
  createA2aPairingRequest,
  deleteA2aPairingRequest,
  getA2aPairingRequest,
  listA2aPairingRequests,
  pruneExpiredA2aPairingRequests,
} from "./pairing-requests.js";
import { db } from "./rows.js";

/**
 * Pending pairing requests.
 *
 * The case that bites is `an expired request reads exactly like one that never
 * existed`: leave expired rows readable and the caller can tell "too late" from
 * "wrong request", which is the distinction a guesser wants and the one
 * `docs/access.md` requires to be invisible.
 */

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-pairing-requests-");
});

afterEach(() => {
  env.dispose();
});

const BASE = {
  granteePeerId: "peer-a",
  publicationId: "pub-1",
} as const;

/**
 * An ASKING row as this build writes one: no publication, and what the link's
 * installation claimed instead. The owner's rows above keep `BASE`.
 */
const ASKING = {
  granteePeerId: "self",
  publicationId: "",
  direction: "import",
  claimed: {
    origin: "https://acme.example",
    shareToken: "r".repeat(43),
    hostAgentId: "researcher",
    peerPublicKey: "their-public-key",
  },
} as const;

describe("pairing requests", () => {
  it("binds a request to its exact peer, publication and direction", async () => {
    const request = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: Date.now() + 60_000,
    });
    expect(getA2aPairingRequest(request.requestId)).toMatchObject({
      direction: "export",
      granteePeerId: "peer-a",
      publicationId: "pub-1",
      attempts: 0,
    });
  });

  it("keeps two opposite-direction requests as two rows", async () => {
    // Two instances asking each other at the same moment. Neither request can
    // stand in for the other, because direction is part of what the code binds.
    const outgoing = await createA2aPairingRequest({ ...ASKING, expiresAtMs: Date.now() + 60_000 });
    const incoming = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: Date.now() + 60_000,
    });
    expect(outgoing.requestId).not.toBe(incoming.requestId);
    expect(listA2aPairingRequests()).toHaveLength(2);
  });

  it("carries the code and the remote id only on the requesting side", async () => {
    const outgoing = await createA2aPairingRequest({
      ...ASKING,
      code: "ABCDE12345",
      remoteRequestId: "their-id",
      expiresAtMs: Date.now() + 60_000,
    });
    const incoming = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: Date.now() + 60_000,
    });
    // The row says it HOLDS one; the code itself comes from the one accessor.
    expect(getA2aPairingRequest(outgoing.requestId)).toMatchObject({
      holdsCode: true,
      remoteRequestId: "their-id",
    });
    expect(readA2aPairingRequestCode(outgoing.requestId)).toBe("ABCDE12345");
    expect(getA2aPairingRequest(incoming.requestId)?.holdsCode).toBe(false);
    expect(readA2aPairingRequestCode(incoming.requestId)).toBeNull();
    expect(getA2aPairingRequest(incoming.requestId)?.remoteRequestId).toBeUndefined();
  });

  it("keeps what a link's installation claimed on the asking row, and nothing of the kind on the owner's", async () => {
    const outgoing = await createA2aPairingRequest({
      ...ASKING,
      claimed: { ...ASKING.claimed, label: "Acme" },
      expiresAtMs: Date.now() + 60_000,
    });
    const incoming = await createA2aPairingRequest({ ...BASE, direction: "export", expiresAtMs: Date.now() + 60_000 });
    expect(getA2aPairingRequest(outgoing.requestId)).toMatchObject({
      publicationId: "",
      claimed: { ...ASKING.claimed, label: "Acme" },
    });
    expect(getA2aPairingRequest(incoming.requestId)?.claimed).toBeUndefined();
  });

  it("reads an asking row from the build before as no request at all, until the pruner takes it", async () => {
    // That build named a publication row and kept no claims, so there is
    // nowhere to poll this row and nothing to prove it from. It must not sit on
    // a page with a code beside it: not listed, no code, and gone at its expiry.
    const now = 1_000_000;
    const before = await createA2aPairingRequest({
      ...BASE,
      direction: "import",
      code: "ABCDE12345",
      remoteRequestId: "their-id",
      expiresAtMs: now + 10,
      now: () => now,
    });
    expect(db().prepare("SELECT request_id FROM a2a_pairing_requests").all()).toEqual([
      { request_id: before.requestId },
    ]);
    expect(getA2aPairingRequest(before.requestId, () => now)).toBeNull();
    expect(listA2aPairingRequests({ now: () => now })).toEqual([]);
    expect(readA2aPairingRequestCode(before.requestId, () => now)).toBeNull();
    // HALF of what a link claimed is the same answer as none of it.
    db()
      .prepare("UPDATE a2a_pairing_requests SET claimed_origin = 'https://acme.example' WHERE request_id = ?")
      .run(before.requestId);
    expect(getA2aPairingRequest(before.requestId, () => now)).toBeNull();
    expect(await pruneExpiredA2aPairingRequests(() => now + 1_000)).toMatchObject({ requests: 1 });
    expect(db().prepare("SELECT request_id FROM a2a_pairing_requests").all()).toEqual([]);
  });

  // THE ONE THAT BITES.
  it("makes an expired request read exactly like one that never existed", async () => {
    const now = 1_000_000;
    const request = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: now + 10,
      now: () => now,
    });
    expect(getA2aPairingRequest(request.requestId, () => now)).not.toBeNull();
    await pruneExpiredA2aPairingRequests(() => now + 1_000);
    expect(getA2aPairingRequest(request.requestId, () => now)).toBeNull();
    expect(getA2aPairingRequest("never-existed", () => now)).toBeNull();
  });

  it("leaves a live request alone when the pruner runs", async () => {
    const now = 1_000_000;
    const request = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: now + 60_000,
      now: () => now,
    });
    await pruneExpiredA2aPairingRequests(() => now + 1_000);
    expect(getA2aPairingRequest(request.requestId, () => now + 1_000)).not.toBeNull();
  });

  it("counts a wrong code and burns the record on the last attempt", async () => {
    let request = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: Date.now() + 60_000,
    });
    expect(await chargeFailedA2aPairingAttempt({ request, maxAttempts: 3 })).toBe("counted");
    request = getA2aPairingRequest(request.requestId)!;
    expect(request.attempts).toBe(1);
    expect(await chargeFailedA2aPairingAttempt({ request, maxAttempts: 3 })).toBe("counted");
    request = getA2aPairingRequest(request.requestId)!;
    expect(request.attempts).toBe(2);
    // The last miss deletes the row, so the next caller cannot tell "you used
    // them all" from "no such request".
    expect(await chargeFailedA2aPairingAttempt({ request, maxAttempts: 3 })).toBe("burned");
    expect(getA2aPairingRequest(request.requestId)).toBeNull();
  });

  it("drops a request outright when asked", async () => {
    const request = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: Date.now() + 60_000,
    });
    await deleteA2aPairingRequest(request.requestId);
    expect(getA2aPairingRequest(request.requestId)).toBeNull();
  });

  it("hides an expired request on read, before any pruner runs", async () => {
    const now = 1_000_000;
    const request = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: now + 10,
      now: () => now,
    });
    expect(getA2aPairingRequest(request.requestId, () => now + 1_000)).toBeNull();
    expect(listA2aPairingRequests({ now: () => now + 1_000 })).toEqual([]);
  });

  it("keeps the LATEST proof for a pending request, and none at all once it is consumed", async () => {
    const request = await createA2aPairingRequest({ ...BASE, direction: "export", expiresAtMs: Date.now() + 60_000 });
    expect(await recordA2aPairingRequesterProof({ requestId: request.requestId, proof: "first" })).toBe(true);
    expect(await recordA2aPairingRequesterProof({ requestId: request.requestId, proof: "second" })).toBe(true);
    expect(getA2aPairingRequest(request.requestId)?.requesterProof).toBe("second");
    // Nothing to write to is an answer, not a throw.
    expect(await recordA2aPairingRequesterProof({ requestId: "never-existed", proof: "x" })).toBe(false);

    expect(await consumeA2aPairingRequest({ requestId: request.requestId, ownerProof: "ours" })).toBe(true);
    expect(await recordA2aPairingRequesterProof({ requestId: request.requestId, proof: "third" })).toBe(false);
    expect(getA2aPairingRequest(request.requestId)).toMatchObject({ requesterProof: "second", ownerProof: "ours" });
  });

  it("consumes a request exactly once, whoever asks second", async () => {
    // The guard is in the statement, so two approvals racing on one row cannot
    // both win, and a replayed one changes nothing.
    const request = await createA2aPairingRequest({ ...BASE, direction: "export", expiresAtMs: Date.now() + 60_000 });
    const [first, second] = await Promise.all([
      consumeA2aPairingRequest({ requestId: request.requestId, ownerProof: "one" }),
      consumeA2aPairingRequest({ requestId: request.requestId, ownerProof: "two" }),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await consumeA2aPairingRequest({ requestId: request.requestId, ownerProof: "three" })).toBe(false);
    expect(getA2aPairingRequest(request.requestId)?.ownerProof).toBe(first ? "one" : "two");
  });

  it("lists pending requests only: a consumed one is kept for one reader, by id", async () => {
    const pending = await createA2aPairingRequest({ ...BASE, direction: "export", expiresAtMs: Date.now() + 60_000 });
    const consumed = await createA2aPairingRequest({
      ...BASE,
      publicationId: "pub-2",
      direction: "export",
      expiresAtMs: Date.now() + 60_000,
    });
    await consumeA2aPairingRequest({ requestId: consumed.requestId, ownerProof: "ours" });
    expect(listA2aPairingRequests().map((row) => row.requestId)).toEqual([pending.requestId]);
    // The status route reads it by id, which is how the asking side gets the proof.
    expect(getA2aPairingRequest(consumed.requestId)?.ownerProof).toBe("ours");
  });

  it("survives a restart", async () => {
    const request = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: Date.now() + 60_000,
    });
    env.restart();
    expect(getA2aPairingRequest(request.requestId)?.publicationId).toBe("pub-1");
  });
});
