/**
 * The visitor binding: the id is the capability, and the row holds its digest.
 *
 * Two claims are worth a test each and the second is the one that could quietly
 * be false.
 *
 *   1  the plaintext never reaches the store, and cannot be recovered from what
 *      does. A property of the code, asserted against the real digest.
 *   2  NO MIGRATION IS NEEDED. That is a claim about the EXISTING columns and
 *      the existing key grammar, so it is proved against the real store and the
 *      real grammar rather than by reading the schema: a context is opened with
 *      a digest under a real open grant, and it is found again by presenting
 *      the plaintext, through `findA2aContext` with nothing adapted.
 *
 * The isolation this buys -- one visitor's ids in another's hands -- is the
 * request handler's to prove over the route, and is pinned there. What is here
 * is the mechanism underneath it.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";

import { A2A_MAX_KEY_SEGMENT_CHARS, a2aContextKey, a2aTaskKey, isKeyableSegment } from "../conversation/correlation.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { findA2aContext, openA2aContext } from "../store/contexts.js";
import { A2A_OPEN_SECRET_MAX_LENGTH, A2A_OPEN_UNHASHABLE_HANDLE } from "./server-secret.js";
import { hashA2aOpenToken, mintA2aOpenToken } from "./token.js";
import {
  a2aOpenVisitorIdHandle,
  a2aOpenVisitorIdMatches,
  mintA2aOpenVisitorId,
  storedA2aOpenVisitorId,
} from "./visitor-ids.js";
import { openTheLink, startOpenTestHarness, type OpenTestHarness } from "./open.test-helpers.js";

let harness: OpenTestHarness;

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-open-ids-" });
});

afterEach(() => {
  harness.dispose();
});

describe("a server-issued visitor id", () => {
  it("is 256 bits, fresh every time, and stored only as its digest", () => {
    const minted = Array.from({ length: 64 }, () => mintA2aOpenVisitorId());

    for (const { id, storedId } of minted) {
      // base64url of 32 bytes is 43 characters. The entropy is the whole
      // defence, so it is asserted rather than assumed.
      expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(storedId).toBe(createHash("sha256").update(id).digest("hex"));
      // The stored form does not contain the plaintext, which is the property a
      // backup, a support dump or a page row depends on.
      expect(storedId).not.toContain(id);
      expect(storedId).toMatch(/^[0-9a-f]{64}$/);
    }

    expect(new Set(minted.map((m) => m.id)).size).toBe(64);
    expect(new Set(minted.map((m) => m.storedId)).size).toBe(64);
  });

  it("makes a key the existing grammar accepts, so the columns need no migration", () => {
    const { storedId } = mintA2aOpenVisitorId();
    expect(isKeyableSegment(storedId)).toBe(true);
    // Not near the bound: a digest is 64 characters against a ceiling of 256,
    // so nothing here is one protocol change away from an unkeyable id.
    expect(storedId.length).toBeLessThan(A2A_MAX_KEY_SEGMENT_CHARS);
    const grantId = "11111111-2222-3333-4444-555555555555";
    expect(a2aContextKey(grantId, storedId)).toBe(`${grantId}:${storedId}`);
    expect(a2aTaskKey(grantId, storedId)).toBe(`${grantId}:${storedId}`);
  });

  it("round-trips through the REAL store under a REAL open grant", async () => {
    const link = await openTheLink(harness);
    const minted = mintA2aOpenVisitorId();

    const opened = await openA2aContext({
      grantId: link.grantId,
      role: "server",
      // THE DIGEST IS WHAT THE COLUMN GETS. Nothing adapts it on the way in.
      peerContextId: minted.storedId,
      localSessionKey: `agent:${harness.agentId}:a2a:open-1`,
      localAgentId: harness.agentId,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    expect(opened.peerContextId).toBe(minted.storedId);

    // And this is the whole lookup the handler will do: take the id the caller
    // presented, hash it, find the row. No second column, no second index.
    const presented = storedA2aOpenVisitorId(minted.id);
    expect(presented).toBe(minted.storedId);
    const found = findA2aContext({ grantId: link.grantId, peerContextId: presented ?? "" });
    expect(found?.contextKey).toBe(opened.contextKey);

    // THE CONTROL: a different id of exactly the same shape finds nothing, so
    // the case above is not passing against a lookup that matches anything.
    const other = mintA2aOpenVisitorId();
    expect(findA2aContext({ grantId: link.grantId, peerContextId: other.storedId })).toBeNull();
  });

  it("refuses anything it could not have minted, before it spends a digest", () => {
    // A stranger chooses this value, so the bound comes before the work.
    expect(storedA2aOpenVisitorId("x".repeat(A2A_OPEN_SECRET_MAX_LENGTH + 1))).toBeNull();
    expect(storedA2aOpenVisitorId("y".repeat(1024 * 1024))).toBeNull();
    expect(storedA2aOpenVisitorId("")).toBeNull();
    expect(storedA2aOpenVisitorId("not base64url!")).toBeNull();
    expect(storedA2aOpenVisitorId("has a space")).toBeNull();
    expect(storedA2aOpenVisitorId(undefined)).toBeNull();
    expect(storedA2aOpenVisitorId(null)).toBeNull();
    expect(storedA2aOpenVisitorId(42)).toBeNull();
    expect(storedA2aOpenVisitorId({ id: "nice try" })).toBeNull();
    // THE CONTROL, because every assertion above is a null: a real id is taken.
    expect(storedA2aOpenVisitorId(mintA2aOpenVisitorId().id)).toMatch(/^[0-9a-f]{64}$/);
    // At the bound exactly, so the comparison is not off by one.
    expect(storedA2aOpenVisitorId("z".repeat(A2A_OPEN_SECRET_MAX_LENGTH))).toMatch(/^[0-9a-f]{64}$/);
  });

  it("compares in constant time and refuses a half-present pair", () => {
    const a = mintA2aOpenVisitorId();
    const b = mintA2aOpenVisitorId();
    expect(a2aOpenVisitorIdMatches(a.storedId, a.storedId)).toBe(true);
    expect(a2aOpenVisitorIdMatches(a.storedId, b.storedId)).toBe(false);
    expect(a2aOpenVisitorIdMatches(null, a.storedId)).toBe(false);
    expect(a2aOpenVisitorIdMatches(a.storedId, undefined)).toBe(false);
    // A presented PLAINTEXT is never a match for a stored digest, which is what
    // stops a careless call site comparing the wrong two values and getting a
    // pass for it.
    expect(a2aOpenVisitorIdMatches(a.id, a.storedId)).toBe(false);
  });

  it("is named in a log by a handle of its digest and never by itself", () => {
    const minted = mintA2aOpenVisitorId();
    const handle = a2aOpenVisitorIdHandle(minted.storedId);
    expect(handle).toBe(minted.storedId.slice(0, 8));
    expect(handle).toHaveLength(8);
    expect(minted.id).not.toContain(handle);
    expect(handle).not.toContain(minted.id);
    // Stable, so an operator can follow one conversation through a log.
    expect(a2aOpenVisitorIdHandle(minted.storedId)).toBe(handle);
    // And a row with no id yet still produces a greppable line.
    expect(a2aOpenVisitorIdHandle(undefined)).toBe(A2A_OPEN_UNHASHABLE_HANDLE);
  });
});

describe("the publication token, after moving onto the shared mechanism", () => {
  it("still mints and hashes exactly as it did", () => {
    const minted = mintA2aOpenToken();
    expect(minted.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(minted.tokenHash).toBe(createHash("sha256").update(minted.token).digest("hex"));
    expect(hashA2aOpenToken(minted.token)).toBe(minted.tokenHash);
    expect(hashA2aOpenToken("not base64url!")).toBeNull();
  });

  it("and a token and a visitor id are two objects on ONE mechanism", () => {
    // Deliberate: the same 256 bits, the same digest, the same bound. The
    // review counted four spellings of this in the runtime already, and a fifth
    // inside this directory would have been that finding repeated. If these
    // ever disagree, two callers have drifted apart and one of them is weaker.
    const token = mintA2aOpenToken();
    expect(storedA2aOpenVisitorId(token.token)).toBe(token.tokenHash);
    const id = mintA2aOpenVisitorId();
    expect(hashA2aOpenToken(id.id)).toBe(id.storedId);
  });
});
