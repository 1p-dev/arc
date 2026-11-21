/**
 * A seat key's hash is stored in a domain of its own (`hashSeatApiKey`), so
 * an image older than the seat keys, rolled back onto this 1p.db, cannot let
 * one in: its `resolveApiKeyByToken` computes `sha256(token)` and finds no
 * row, where it would otherwise accept the key as an ordinary one with none of
 * the seat checks. The new lookup finds it, and only through the gate.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createApiKey,
  hashApiKey,
  isKnownSeatKeyToken,
  reissueApiKey,
  resolveApiKeyByToken,
} from "../gateway/api-keys-store.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { endHarnessSessionKey } from "./harness-session.js";
import {
  HARNESS_SESSION,
  harnessSessionKey,
  setUpSeatKeyWorld,
  settle,
  tearDownSeatKeyWorld,
} from "./seat-keys.test-helpers.js";

beforeEach(async () => {
  await setUpSeatKeyWorld();
});

afterEach(async () => {
  await tearDownSeatKeyWorld();
});

/** What an image without seat keys does with a presented token: the plain-hash lookup, and nothing else. */
function oldImageLookup(token: string): unknown {
  return getPlayerOneDb()
    .prepare("SELECT id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL")
    .get(hashApiKey(token));
}

describe("a seat key's stored hash", () => {
  it("is found by no old-style lookup, and by the new one only through the gate", async () => {
    const { token: secret, keyId } = await harnessSessionKey(); // secret-scan-ok: minted in a temp database
    expect(oldImageLookup(secret)).toBeUndefined();
    expect(resolveApiKeyByToken(secret)?.id).toBe(keyId);
    await endHarnessSessionKey(HARNESS_SESSION, "released");
    await settle();
    expect(resolveApiKeyByToken(secret)).toBeNull();
  });

  it("is refused when no seat row stands behind it, never taken for an ordinary key", () => {
    const orphan = createApiKey({ name: "seat hash, no seat", scopes: ["completions"], hash: "seat" });
    expect(oldImageLookup(orphan.token)).toBeUndefined();
    expect(resolveApiKeyByToken(orphan.token)).toBeNull();
  });

  it("leaves an ordinary key exactly as it was", () => {
    const plain = createApiKey({ name: "an app", scopes: ["completions"] });
    expect(oldImageLookup(plain.token)).toEqual({ id: plain.record.id });
    expect(resolveApiKeyByToken(plain.token)?.id).toBe(plain.record.id);
    expect(isKnownSeatKeyToken(plain.token)).toBe(false);
  });

  it("is known as a seat key's to the failure counter, live or ended, and nothing else is", async () => {
    const { token: secret } = await harnessSessionKey(); // secret-scan-ok: minted in a temp database
    expect(isKnownSeatKeyToken(secret)).toBe(true);
    await endHarnessSessionKey(HARNESS_SESSION, "released");
    await settle();
    expect(isKnownSeatKeyToken(secret)).toBe(true);
    expect(isKnownSeatKeyToken(`${secret}x`)).toBe(false);
    expect(isKnownSeatKeyToken("not-a-key")).toBe(false);
  });

  it("cannot be reissued into an ordinary hash by the store either", async () => {
    const { token, keyId } = await harnessSessionKey(); // secret-scan-ok: minted in a temp database
    expect(reissueApiKey(keyId)).toBeNull();
    expect(resolveApiKeyByToken(token)?.id).toBe(keyId);
  });
});
