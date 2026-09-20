import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { EASY_DB_SCHEMA_VERSION, migrateEasyDb } from "../easy-db/schema.js";
import {
  API_KEY_TOKEN_PREFIX,
  HISTORY_READ_SERVICE_KEY_NAME,
  createApiKey,
  ensureHistoryReadServiceApiKey,
  generateApiKey,
  hashApiKey,
  listApiKeys,
  resolveApiKeyByToken,
  revokeApiKey,
  touchApiKeyUsage,
  type ApiKeyScope,
} from "./api-keys-store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-db-api-keys-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function storedRecord(id: string) {
  return listApiKeys().find((entry) => entry.id === id);
}

describe("api_keys migration", () => {
  it("creates the api_keys table idempotently and keeps the current schema version", () => {
    const db = getEasyDb();
    const readSchemaVersion = () =>
      (db.prepare("SELECT value FROM easy_meta WHERE key = 'schema_version'").get() as { value?: string } | undefined)
        ?.value;
    const afterFirstMigration = readSchemaVersion();
    migrateEasyDb(db); // Second run must be a no-op.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'api_keys'").get()).toEqual({
      name: "api_keys",
    });
    // Idempotency: re-running the migration must not advance the stamp.
    expect(readSchemaVersion()).toBe(afterFirstMigration);
    // The head of the chain, ASKED rather than copied. This was the literal
    // "36" and a comment saying the constant was unexported and the number had
    // to be bumped by hand alongside every new migration. It is exported, it
    // was not bumped, and three A2A migrations took it to 44 while this file
    // went quietly red. A copy of a number is a copy that drifts; what this
    // case is about is that migrating twice does not advance the stamp, which
    // the assertion above it makes, and that the stamp the runtime wrote is the
    // one the code says it should be, which is this. The deliberate tripwire
    // that a new migration must be acknowledged by a person lives in
    // `easy-db/schema.test.ts`, where it is the subject rather than a detail.
    expect(readSchemaVersion()).toBe(String(EASY_DB_SCHEMA_VERSION));
  });
});

describe("generateApiKey / hashApiKey", () => {
  it("generates ek_ tokens with a 12-char display prefix and a stable sha256/base64url hash", () => {
    const { token, keyPrefix, keyHash } = generateApiKey();
    expect(token.startsWith(API_KEY_TOKEN_PREFIX)).toBe(true);
    // 32 random bytes encode to 43 unpadded base64url chars.
    expect(token).toHaveLength(API_KEY_TOKEN_PREFIX.length + 43);
    expect(keyPrefix).toBe(token.slice(0, 12));
    expect(keyHash).toBe(hashApiKey(token));
    expect(hashApiKey(token)).toBe(hashApiKey(token));
    expect(hashApiKey(token)).not.toBe(hashApiKey(`${token}x`));
    expect(generateApiKey().token).not.toBe(token);
  });
});

describe("createApiKey", () => {
  it("returns the plaintext token once and persists only the hash", () => {
    const { record, token } = createApiKey({ name: "CLI key" });
    expect(record.id.startsWith("ak_")).toBe(true);
    expect(record.name).toBe("CLI key");
    expect(record.keyPrefix).toBe(token.slice(0, 12));
    expect(record.scopes).toEqual(["completions"]);
    expect(record.expiresAt).toBeNull();
    expect(record.revokedAt).toBeNull();
    expect(record.lastUsedAt).toBeNull();
    expect(record.useCount).toBe(0);

    const row = getEasyDb().prepare("SELECT * FROM api_keys WHERE id = ?").get(record.id) as
      | Record<string, unknown>
      | undefined;
    expect(row).toBeDefined();
    expect(row?.["key_hash"]).toBe(hashApiKey(token));
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it("trims the name, defaults scopes, and accepts an explicit expiry", () => {
    const expiresAt = Date.now() + 60_000;
    const { record } = createApiKey({ name: "  scoped  ", expiresAt });
    expect(record.name).toBe("scoped");
    expect(record.scopes).toEqual(["completions"]);
    expect(record.expiresAt).toBe(expiresAt);
  });

  it("rejects empty names, unknown scopes, and invalid expiry values", () => {
    expect(() => createApiKey({ name: "   " })).toThrow();
    expect(() => createApiKey({ name: "x", scopes: ["bogus"] as unknown as ApiKeyScope[] })).toThrow();
    expect(() => createApiKey({ name: "x", expiresAt: 0 })).toThrow();
    expect(() => createApiKey({ name: "x", expiresAt: -5 })).toThrow();
    expect(() => createApiKey({ name: "x", expiresAt: 1.5 })).toThrow();
  });

  it("persists the history.read scope independently of completions", () => {
    const { record, token } = createApiKey({ name: "history reader", scopes: ["history.read"] });
    expect(record.scopes).toEqual(["history.read"]);
    expect(resolveApiKeyByToken(token)?.scopes).toEqual(["history.read"]);
  });
});

describe("ensureHistoryReadServiceApiKey", () => {
  it("creates one dedicated key and returns its raw token only on creation", () => {
    const first = ensureHistoryReadServiceApiKey();
    expect(first.created).toBe(true);
    expect(first.record.name).toBe(HISTORY_READ_SERVICE_KEY_NAME);
    expect(first.record.scopes).toEqual(["history.read"]);
    expect(first.token).toMatch(/^ek_/);

    const second = ensureHistoryReadServiceApiKey();
    expect(second).toMatchObject({ created: false, record: { id: first.record.id } });
    expect(second.token).toBeUndefined();
    expect(listApiKeys().filter((record) => record.name === HISTORY_READ_SERVICE_KEY_NAME)).toHaveLength(1);
  });

  it("returns a caller-owned token only when it proves the existing row", () => {
    const first = ensureHistoryReadServiceApiKey();
    expect(first.created).toBe(true);
    if (!first.created) {
      throw new Error("service key was not created");
    }
    const proven = ensureHistoryReadServiceApiKey({ knownToken: first.token });
    expect(proven).toMatchObject({ created: false, token: first.token });
    expect(ensureHistoryReadServiceApiKey({ knownToken: "ek_wrong" }).token).toBeUndefined();
  });

  it("rotates an unproven dedicated row only in explicit repair mode", () => {
    const first = ensureHistoryReadServiceApiKey();
    expect(first.created).toBe(true);

    const repaired = ensureHistoryReadServiceApiKey({
      knownToken: "ek_stale",
      replaceUnproven: true,
    });

    expect(repaired.created).toBe(true);
    if (!repaired.created) {
      throw new Error("service key was not repaired");
    }
    expect(repaired.record.id).not.toBe(first.record.id);
    expect(repaired.token).toMatch(/^ek_/);
    expect(storedRecord(first.record.id)?.revokedAt).not.toBeNull();
    expect(resolveApiKeyByToken(repaired.token)).toMatchObject({ id: repaired.record.id });
  });

  it("keeps the proven row and retires duplicate dedicated rows in repair mode", () => {
    const first = ensureHistoryReadServiceApiKey();
    expect(first.created).toBe(true);
    if (!first.created) {
      throw new Error("service key was not created");
    }
    const duplicate = createApiKey({
      name: HISTORY_READ_SERVICE_KEY_NAME,
      scopes: ["history.read"],
    });

    const repaired = ensureHistoryReadServiceApiKey({
      knownToken: first.token, // secret-scan-ok: generated test credential
      replaceUnproven: true,
    });

    expect(repaired).toMatchObject({ created: false, record: { id: first.record.id } });
    expect(storedRecord(first.record.id)?.revokedAt).toBeNull();
    expect(storedRecord(duplicate.record.id)?.revokedAt).not.toBeNull();
  });

  it("does not reuse or mutate a same-name key with broader scopes", () => {
    const mixed = createApiKey({
      name: HISTORY_READ_SERVICE_KEY_NAME,
      scopes: ["history.read", "completions"],
    });

    const created = ensureHistoryReadServiceApiKey({ knownToken: mixed.token });
    expect(created.created).toBe(true);
    expect(created.record.id).not.toBe(mixed.record.id);
    expect(created.record.scopes).toEqual(["history.read"]);
    expect(storedRecord(mixed.record.id)).toMatchObject({
      scopes: ["history.read", "completions"],
      revokedAt: null,
    });

    const reused = ensureHistoryReadServiceApiKey({ knownToken: mixed.token });
    expect(reused).toMatchObject({ created: false, record: { id: created.record.id } });
    expect(reused.token).toBeUndefined();
    expect(listApiKeys().filter((record) => record.name === HISTORY_READ_SERVICE_KEY_NAME)).toHaveLength(2);
  });
});

describe("listApiKeys", () => {
  it("lists every key newest first, with no keyHash on the public record", () => {
    const first = createApiKey({ name: "first" });
    createApiKey({ name: "second" });
    createApiKey({ name: "third" });
    revokeApiKey(first.record.id); // Revoked rows stay listed.

    const records = listApiKeys();
    expect(records.map((record) => record.name).toSorted()).toEqual(["first", "second", "third"]);
    expect(records[0].createdAt).toBeGreaterThanOrEqual(records[1].createdAt);
    expect(records[1].createdAt).toBeGreaterThanOrEqual(records[2].createdAt);
    for (const record of records) {
      expect("keyHash" in record).toBe(false);
      expect("key_hash" in record).toBe(false);
    }
    expect(storedRecord(first.record.id)?.revokedAt).not.toBeNull();
  });
});

describe("resolveApiKeyByToken", () => {
  it("resolves a valid active token", () => {
    const { record, token } = createApiKey({ name: "active" });
    const resolved = resolveApiKeyByToken(token);
    expect(resolved?.id).toBe(record.id);
    expect(resolved?.name).toBe("active");
    expect(resolved?.scopes).toEqual(["completions"]);
  });

  it("rejects unknown, wrong-prefix, and malformed tokens", () => {
    createApiKey({ name: "real" });
    expect(resolveApiKeyByToken("ek_unknown-token")).toBeNull();
    expect(resolveApiKeyByToken("elrc_looks-like-a-capability")).toBeNull();
    expect(resolveApiKeyByToken("")).toBeNull();
  });

  it("rejects revoked tokens", () => {
    const { record, token } = createApiKey({ name: "revoked" });
    expect(revokeApiKey(record.id)).toBe(true);
    expect(resolveApiKeyByToken(token)).toBeNull();
  });

  it("honors the expiry boundary: past expires, future resolves", () => {
    const past = createApiKey({ name: "past", expiresAt: Date.now() - 1 });
    expect(resolveApiKeyByToken(past.token)).toBeNull();

    const future = createApiKey({ name: "future", expiresAt: Date.now() + 60_000 });
    expect(resolveApiKeyByToken(future.token)?.id).toBe(future.record.id);
  });
});

describe("revokeApiKey", () => {
  it("is idempotent: true once, false on repeat or unknown id", () => {
    const { record } = createApiKey({ name: "key" });
    expect(revokeApiKey(record.id)).toBe(true);
    expect(revokeApiKey(record.id)).toBe(false);
    expect(revokeApiKey("ak_missing")).toBe(false);
    expect(storedRecord(record.id)?.revokedAt).not.toBeNull();
  });
});

describe("touchApiKeyUsage", () => {
  it("increments use_count every call and throttles last_used_at writes to one per 60s", () => {
    const { record } = createApiKey({ name: "metered" });
    const t0 = 1_800_000_000_000;

    touchApiKeyUsage(record.id, t0);
    expect(storedRecord(record.id)?.useCount).toBe(1);
    expect(storedRecord(record.id)?.lastUsedAt).toBe(t0);

    touchApiKeyUsage(record.id, t0 + 1_000);
    expect(storedRecord(record.id)?.useCount).toBe(2);
    expect(storedRecord(record.id)?.lastUsedAt).toBe(t0); // Inside the 60s window.

    touchApiKeyUsage(record.id, t0 + 59_999);
    expect(storedRecord(record.id)?.useCount).toBe(3);
    expect(storedRecord(record.id)?.lastUsedAt).toBe(t0); // Still throttled.

    touchApiKeyUsage(record.id, t0 + 60_001);
    expect(storedRecord(record.id)?.useCount).toBe(4);
    expect(storedRecord(record.id)?.lastUsedAt).toBe(t0 + 60_001); // Stale: rewritten.
  });

  it("is a no-op for unknown ids", () => {
    expect(() => touchApiKeyUsage("ak_missing", 1_800_000_000_000)).not.toThrow();
  });
});
