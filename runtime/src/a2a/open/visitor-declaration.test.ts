/**
 * A public caller's declared visitor id: read strictly, keyed by this instance
 * alone, and never kept in the clear.
 *
 * What the key is FOR (one contact across conversations) and what it must
 * never be (authority) are proved over the real handler in
 * `request-handler.test.ts`; this file is the reader and the digest.
 */

import { createHmac, createPrivateKey, hkdfSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { a2aInstanceHmac } from "../instance-hmac.js";
import { ensureSelfA2aPeer } from "../service.js";
import { deriveA2aSubjectId } from "../subject-id.js";
import {
  A2A_OPEN_VISITOR_METADATA_KEY,
  a2aOpenDeclaredVisitorKey,
  isA2aOpenDeclaredVisitorKey,
  readA2aOpenVisitorDeclaration,
} from "./visitor-declaration.js";

const PUBLICATION = "0b6f1c9e-4d0a-4f3e-9d2b-7a1c5e8f2a10";
const OTHER_PUBLICATION = "5c2d8e1f-7a3b-4c9d-8e0f-1a2b3c4d5e6f";
const ID = "Zk3-q_9xLmP2vB7wR4tY";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-open-visitor-declaration-");
});

afterEach(() => {
  env.dispose();
});

describe("reading the declaration", () => {
  const bag = (value: unknown) => ({ [A2A_OPEN_VISITOR_METADATA_KEY]: value });

  it("reads a base64url id of 16 to 64 characters, and ignores fields beside it", () => {
    expect(readA2aOpenVisitorDeclaration(bag({ id: ID }))).toBe(ID);
    expect(readA2aOpenVisitorDeclaration(bag({ id: "a".repeat(16) }))).toBe("a".repeat(16));
    expect(readA2aOpenVisitorDeclaration(bag({ id: "A".repeat(64) }))).toBe("A".repeat(64));
    expect(readA2aOpenVisitorDeclaration(bag({ id: ID, kind: "browser" }))).toBe(ID);
  });

  it("is no declaration for anything else, without refusing anything", () => {
    for (const metadata of [
      undefined,
      null,
      [],
      {},
      bag(ID),
      bag([{ id: ID }]),
      bag({}),
      bag({ id: 1234567890123456 }),
      bag({ id: "a".repeat(15) }),
      bag({ id: "a".repeat(65) }),
      bag({ id: "a".repeat(10_000) }),
      bag({ id: `${ID}=` }),
      bag({ id: `${ID}.` }),
      bag({ id: `${ID}/x` }),
      bag({ id: ` ${ID}` }),
      bag({ id: `${ID}\n` }),
    ]) {
      expect(readA2aOpenVisitorDeclaration(metadata), JSON.stringify(metadata)).toBeUndefined();
    }
  });
});

describe("the key a declared id is filed under", () => {
  it("is a keyed digest: stable, marked, per publication, and not the id", async () => {
    expect((await ensureSelfA2aPeer()).ok).toBe(true);
    const key = a2aOpenDeclaredVisitorKey(PUBLICATION, ID);
    expect(key).toMatch(/^v\.[A-Za-z0-9_-]{43}$/);
    expect(isA2aOpenDeclaredVisitorKey(key!)).toBe(true);
    expect(key).not.toContain(ID);
    expect(a2aOpenDeclaredVisitorKey(PUBLICATION, ID)).toBe(key);
    expect(a2aOpenDeclaredVisitorKey(OTHER_PUBLICATION, ID)).not.toBe(key);
    expect(a2aOpenDeclaredVisitorKey(PUBLICATION, `${ID}x`)).not.toBe(key);
    // A conversation digest is hex, so it is never mistaken for one.
    expect(isA2aOpenDeclaredVisitorKey("3f".repeat(32))).toBe(false);
  });

  it("is under a key of its own, not the subject id's", async () => {
    expect((await ensureSelfA2aPeer()).ok).toBe(true);
    // The same input under both purposes: one key would give one digest.
    const input = `${PUBLICATION}\n${ID}`;
    const visitor = a2aInstanceHmac("player-one.a2a.open.visitor", input);
    expect(a2aOpenDeclaredVisitorKey(PUBLICATION, ID)).toBe(`v.${visitor}`);
    expect(a2aInstanceHmac("player-one.a2a.subject", input)).not.toBe(visitor);
    // And the subject id is exactly what it was before the key moved into its
    // own module, by the derivation written out longhand: a peer already keys
    // our speakers by it, so a changed digest would split every one of them.
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("no identity");
    }
    const ikm = createPrivateKey(identity.identity.privateKeyPem).export({ format: "der", type: "pkcs8" });
    const subjectKey = Buffer.from(hkdfSync("sha256", ikm, "player-one.a2a.subject", "v1", 32));
    expect(deriveA2aSubjectId({ kind: "agent", agentId: "x" })).toBe(
      createHmac("sha256", subjectKey).update("agent:x").digest("base64url"),
    );
  });

  it("belongs to this instance: another identity keys the same id differently", async () => {
    expect((await ensureSelfA2aPeer()).ok).toBe(true);
    const here = a2aOpenDeclaredVisitorKey(PUBLICATION, ID);
    const elsewhere = createA2aTestEnvironment("a2a-open-visitor-declaration-other-");
    try {
      expect((await ensureSelfA2aPeer()).ok).toBe(true);
      expect(a2aOpenDeclaredVisitorKey(PUBLICATION, ID)).not.toBe(here);
    } finally {
      elsewhere.dispose();
    }
  });

  it("is undefined, never minted, on an instance with no identity", () => {
    expect(a2aOpenDeclaredVisitorKey(PUBLICATION, ID)).toBeUndefined();
  });
});
