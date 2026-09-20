import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import {
  chargeFailedA2aPairingAttempt,
  readA2aPairingRequestCode,
  createA2aPairingRequest,
  deleteA2aPairingRequest,
  getA2aPairingRequest,
  listA2aPairingRequests,
  pruneExpiredA2aPairingRequests,
} from "./pairing-requests.js";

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
  codeHash: "hash-of-a-code",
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
      codeHash: "hash-of-a-code",
      attempts: 0,
    });
  });

  it("keeps two opposite-direction requests as two rows", async () => {
    // Two instances asking each other at the same moment. Neither request can
    // stand in for the other, because direction is part of what the code binds.
    const outgoing = await createA2aPairingRequest({
      ...BASE,
      direction: "import",
      expiresAtMs: Date.now() + 60_000,
    });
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
      ...BASE,
      direction: "import",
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

  it("survives a restart", async () => {
    const request = await createA2aPairingRequest({
      ...BASE,
      direction: "export",
      expiresAtMs: Date.now() + 60_000,
    });
    env.restart();
    expect(getA2aPairingRequest(request.requestId)?.codeHash).toBe("hash-of-a-code");
  });
});
