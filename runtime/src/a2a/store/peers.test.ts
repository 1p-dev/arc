import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { deriveA2aPeerKeyId, getA2aPeerByKeyId, listA2aPeers, moveA2aPeerToKey, upsertA2aPeer } from "./peers.js";

/**
 * A peer is its key.
 *
 * The case that bites is `gives a different key its own row`: let one peer row
 * absorb a new key and an unapproved rotation silently inherits every grant the
 * old key held, which is the exact failure `docs/access.md` requires to fail
 * closed.
 */

const ALICE = createA2aTestKeys();
const BOB = createA2aTestKeys();

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-peers-");
});

afterEach(() => {
  env.dispose();
});

describe("peer identity", () => {
  it("derives the key id from the key rather than taking one", async () => {
    const peer = await upsertA2aPeer({ publicKey: ALICE.publicKey });
    expect(peer.keyId).toBe(deriveA2aPeerKeyId(ALICE.publicKey));
    expect(peer.keyId).toBe(ALICE.keyId);
  });

  it("refuses a public key it cannot read", () => {
    expect(() => deriveA2aPeerKeyId("")).toThrow(/usable Ed25519 key/);
  });

  it("returns the same row for the same key and only updates the label", async () => {
    const first = await upsertA2aPeer({ publicKey: ALICE.publicKey, label: "acme" });
    const again = await upsertA2aPeer({ publicKey: ALICE.publicKey, label: "acme renamed" });
    expect(again.peerId).toBe(first.peerId);
    expect(again.label).toBe("acme renamed");
    expect(listA2aPeers()).toHaveLength(1);
  });

  // THE ONE THAT BITES.
  it("gives a different key its own row", async () => {
    const alice = await upsertA2aPeer({ publicKey: ALICE.publicKey });
    const bob = await upsertA2aPeer({ publicKey: BOB.publicKey });
    expect(bob.peerId).not.toBe(alice.peerId);
    expect(listA2aPeers()).toHaveLength(2);
    expect(getA2aPeerByKeyId(ALICE.keyId)?.peerId).toBe(alice.peerId);
  });

  it("refuses to move a remote peer onto a new key", async () => {
    // Replacing a remote peer's key in place is exactly what an unapproved
    // rotation would need, so the update names is_self = 1 and changes nothing.
    const remote = await upsertA2aPeer({ publicKey: ALICE.publicKey });
    const after = await moveA2aPeerToKey({ peerId: remote.peerId, publicKey: BOB.publicKey });
    expect(after?.keyId).toBe(ALICE.keyId);
    expect(getA2aPeerByKeyId(BOB.keyId)).toBeNull();
  });

  it("moves this instance's own row onto its new key", async () => {
    const own = await upsertA2aPeer({ publicKey: ALICE.publicKey, isSelf: true });
    const moved = await moveA2aPeerToKey({ peerId: own.peerId, publicKey: BOB.publicKey });
    expect(moved).toMatchObject({ peerId: own.peerId, keyId: BOB.keyId, isSelf: true });
    expect(listA2aPeers()).toHaveLength(1);
  });

  it("never lets two rows claim one key", async () => {
    const remote = await upsertA2aPeer({ publicKey: ALICE.publicKey });
    const own = await upsertA2aPeer({ publicKey: BOB.publicKey, isSelf: true });
    await expect(moveA2aPeerToKey({ peerId: own.peerId, publicKey: ALICE.publicKey })).rejects.toThrow();
    expect(getA2aPeerByKeyId(BOB.keyId)?.peerId).toBe(own.peerId);
    expect(getA2aPeerByKeyId(ALICE.keyId)?.peerId).toBe(remote.peerId);
  });

  it("survives a restart", async () => {
    const peer = await upsertA2aPeer({ publicKey: ALICE.publicKey, label: "acme" });
    env.restart();
    expect(getA2aPeerByKeyId(ALICE.keyId)).toMatchObject({ peerId: peer.peerId, label: "acme" });
  });
});
