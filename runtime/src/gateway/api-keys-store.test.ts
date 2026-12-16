import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApiKeyScope } from "../canon/api-key-scopes.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  API_KEY_TOKEN_PREFIX,
  HISTORY_READ_SERVICE_KEY_NAME,
  MAX_API_KEY_ALLOWED_MODELS,
  countLiveApiKeysByPool,
  createApiKey,
  describeApiKeyScopeProblem,
  ensureHistoryReadServiceApiKey,
  generateApiKey,
  hashApiKey,
  listApiKeys,
  mintApiKeyId,
  reissueApiKey,
  resolveApiKeyByToken,
  resolveLiveApiKeyById,
  revokeApiKey,
  setApiKeyOwner,
  touchApiKeyUsage,
  updateApiKeyBinding,
} from "./api-keys-store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-api-keys-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function storedRecord(id: string) {
  return listApiKeys().find((entry) => entry.id === id);
}

describe("api_keys migration", () => {
  it("creates the api_keys table idempotently and keeps the current schema version", () => {
    const db = getPlayerOneDb();
    const readSchemaVersion = () =>
      (
        db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get() as
          | { value?: string }
          | undefined
      )?.value;
    const afterFirstMigration = readSchemaVersion();
    migratePlayerOneDb(db); // Second run must be a no-op.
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
    // `player-one-db/schema.test.ts`, where it is the subject rather than a detail.
    expect(readSchemaVersion()).toBe(String(PLAYER_ONE_DB_SCHEMA_VERSION));
  });
});

describe("api_keys.contact_id", () => {
  it("is added to a table made before it, once, without a schema-version bump, and old rows read as no contact", () => {
    closePlayerOneDb();
    const path = join(directory, "legacy.db");
    // The table as it stood before harness keys: no contact_id column.
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE api_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)), created_at INTEGER NOT NULL,
      expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER, use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0)
    )`);
    legacy
      .prepare(
        "INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("ak_old", "old key", "ek_old", "hash-old", JSON.stringify(["completions"]), 1);
    legacy.close();

    setPlayerOneDbPathForTests(path);
    const db = getPlayerOneDb();
    const columns = () =>
      (db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>).map((column) => column.name);
    expect(columns()).toContain("contact_id");
    migratePlayerOneDb(db); // Idempotent: a second run adds nothing and does not throw.
    expect(columns().filter((name) => name === "contact_id")).toHaveLength(1);
    expect(
      (db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get() as { value: string }).value,
    ).toBe(String(PLAYER_ONE_DB_SCHEMA_VERSION));
    expect(storedRecord("ak_old")).toMatchObject({ name: "old key", scopes: ["completions"], contactId: null });
  });
});

describe("harness keys (MCP scopes)", () => {
  it("stores the contact with the key and reads it back through every lookup", () => {
    const id = mintApiKeyId();
    const { record, token } = createApiKey({
      id,
      name: "Claude Code",
      scopes: ["mcp.read", "mcp.chat"],
      contactId: "contact_1",
    });
    expect(record).toMatchObject({ id, scopes: ["mcp.read", "mcp.chat"], contactId: "contact_1" });
    expect(resolveApiKeyByToken(token)).toMatchObject({ id, contactId: "contact_1", scopes: ["mcp.read", "mcp.chat"] });
    expect(storedRecord(id)?.contactId).toBe("contact_1");
    // A model key has no contact.
    expect(createApiKey({ name: "model key" }).record.contactId).toBeNull();
  });

  it("never makes a harness key without a contact, nor gives a model key one", () => {
    expect(() => createApiKey({ name: "x", scopes: ["mcp.read"] })).toThrow(/needs a contact/);
    expect(() => createApiKey({ name: "x", scopes: ["mcp.read"], contactId: "  " })).toThrow(/needs a contact/);
    expect(() => createApiKey({ name: "x", scopes: ["completions"], contactId: "contact_1" })).toThrow(
      /only a key with MCP scopes/,
    );
    expect(listApiKeys()).toEqual([]);
  });

  it("refuses a scope set that is not one surface's: mixed families, owner/model without base scope, empty, unknown", () => {
    for (const scopes of [
      ["mcp.read", "completions"],
      ["history.read", "mcp.chat"],
      ["mcp.owner"],
      ["mcp.owner", "mcp.read"],
      ["mcp.model"],
      ["mcp.model", "mcp.read"],
      ["completions.owner"],
      ["history.read", "completions.owner"],
      ["phone-line", "completions.owner"],
      ["history.read", "completions", "completions.owner"],
      ["phone-line", "completions", "completions.owner"],
      ["mcp.chat", "completions.owner"],
      [],
      ["mcp.admin"],
    ]) {
      expect(describeApiKeyScopeProblem(scopes), JSON.stringify(scopes)).not.toBeNull();
      expect(
        () => createApiKey({ name: "x", scopes: scopes as ApiKeyScope[], contactId: "contact_1" }),
        JSON.stringify(scopes),
      ).toThrow();
    }
    expect(describeApiKeyScopeProblem(["mcp.owner", "mcp.chat"])).toBeNull();
    expect(describeApiKeyScopeProblem(["mcp.model", "mcp.chat"])).toBeNull();
    expect(describeApiKeyScopeProblem(["completions", "completions.owner"])).toBeNull();
    expect(describeApiKeyScopeProblem(["history.read", "completions"])).toBeNull();
    expect(listApiKeys()).toEqual([]);
  });

  it("keeps MCP scopes when it reads a row back, and drops a scope nobody knows", () => {
    const { record } = createApiKey({ name: "harness", scopes: ["mcp.memory", "mcp.decide"], contactId: "contact_1" });
    getPlayerOneDb()
      .prepare("UPDATE api_keys SET scopes_json = ? WHERE id = ?")
      .run(JSON.stringify(["mcp.memory", "mcp.admin", "mcp.decide"]), record.id);
    expect(storedRecord(record.id)?.scopes).toEqual(["mcp.memory", "mcp.decide"]);
  });

  it("takes only an id it could have minted", () => {
    expect(mintApiKeyId()).toMatch(/^ak_[A-Za-z0-9_-]{22}$/);
    expect(() => createApiKey({ id: "contact_1", name: "x" })).toThrow(/start with ak_/);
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

    const row = getPlayerOneDb().prepare("SELECT * FROM api_keys WHERE id = ?").get(record.id) as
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

describe("reissueApiKey", () => {
  it("gives a live key a new secret: the old one stops resolving, the new one resolves to the same key", () => {
    const created = createApiKey({
      id: mintApiKeyId(),
      name: "Claude Code (laptop)",
      scopes: ["mcp.read", "mcp.chat", "mcp.owner"],
      contactId: "contact_1",
      expiresAt: Date.now() + 60_000,
    });
    touchApiKeyUsage(created.record.id);
    const before = storedRecord(created.record.id);

    const reissued = reissueApiKey(created.record.id);
    expect(reissued).not.toBeNull();
    expect(reissued!.token).not.toBe(created.token);
    expect(reissued!.token.startsWith(API_KEY_TOKEN_PREFIX)).toBe(true);
    expect(resolveApiKeyByToken(created.token)).toBeNull();
    expect(resolveApiKeyByToken(reissued!.token)?.id).toBe(created.record.id);

    // Everything but the secret stays: the id, name, scopes, contact, expiry,
    // created date and history. Only the display prefix follows the new secret.
    expect(reissued!.record).toEqual({ ...before, keyPrefix: reissued!.token.slice(0, 12) });
    expect(storedRecord(created.record.id)).toEqual(reissued!.record);
    expect(listApiKeys()).toHaveLength(1);
    const row = getPlayerOneDb().prepare("SELECT key_hash FROM api_keys WHERE id = ?").get(created.record.id) as {
      key_hash: string;
    };
    expect(row.key_hash).toBe(hashApiKey(reissued!.token));
  });

  it("refuses an unknown, revoked or expired key, and leaves it as it was", () => {
    expect(reissueApiKey("ak_missing")).toBeNull();

    const revoked = createApiKey({ name: "revoked" });
    revokeApiKey(revoked.record.id);
    const revokedBefore = storedRecord(revoked.record.id);
    expect(reissueApiKey(revoked.record.id)).toBeNull();
    expect(storedRecord(revoked.record.id)).toEqual(revokedBefore);

    const expired = createApiKey({ name: "expired", expiresAt: Date.now() + 1_000 });
    expect(reissueApiKey(expired.record.id, Date.now() + 2_000)).toBeNull();
    expect(storedRecord(expired.record.id)?.keyPrefix).toBe(expired.record.keyPrefix);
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

describe("setApiKeyOwner", () => {
  it("toggles completions.owner on and off on a live completions key, and reissue preserves it", () => {
    const created = createApiKey({ name: "my script" });
    expect(created.record.scopes).toEqual(["completions"]);

    const turnedOn = setApiKeyOwner(created.record.id, true);
    expect(turnedOn).toEqual({
      ok: true,
      record: expect.objectContaining({ id: created.record.id, scopes: ["completions", "completions.owner"] }),
    });
    expect(resolveLiveApiKeyById(created.record.id)?.scopes).toEqual(["completions", "completions.owner"]);

    const reissued = reissueApiKey(created.record.id);
    expect(reissued?.record.scopes).toEqual(["completions", "completions.owner"]);

    const turnedOff = setApiKeyOwner(created.record.id, false);
    expect(turnedOff).toEqual({
      ok: true,
      record: expect.objectContaining({ id: created.record.id, scopes: ["completions"] }),
    });
    expect(resolveLiveApiKeyById(created.record.id)?.scopes).toEqual(["completions"]);
  });

  it("refuses unknown, revoked, expired, seat, MCP and service keys", () => {
    expect(setApiKeyOwner("ak_missing", true)).toEqual({ ok: false, reason: "not_live" });

    const revoked = createApiKey({ name: "revoked" });
    revokeApiKey(revoked.record.id);
    expect(setApiKeyOwner(revoked.record.id, true)).toEqual({ ok: false, reason: "not_live" });

    const expired = createApiKey({ name: "expired", expiresAt: Date.now() + 1_000 });
    expect(setApiKeyOwner(expired.record.id, true, Date.now() + 2_000)).toEqual({ ok: false, reason: "not_live" });

    const mcp = createApiKey({ name: "harness", scopes: ["mcp.read", "mcp.chat"], contactId: "c_1" });
    expect(setApiKeyOwner(mcp.record.id, true)).toEqual({ ok: false, reason: "not_completions_key" });

    const history = createApiKey({ name: "reader", scopes: ["history.read"] });
    expect(setApiKeyOwner(history.record.id, true)).toEqual({ ok: false, reason: "not_completions_key" });

    const phone = createApiKey({ name: "line", scopes: ["phone-line"] });
    expect(setApiKeyOwner(phone.record.id, true)).toEqual({ ok: false, reason: "not_completions_key" });

    const seat = createApiKey({ name: "seat", scopes: ["completions"], hash: "seat" });
    const now = Date.now();
    getPlayerOneDb()
      .prepare(
        `INSERT INTO seat_keys (key_id, claim_id, resource, session_key, agent_id, project_id, vault_item_id, created_at, expires_at)
         VALUES (?, 'claim-1', 'harness:claude', 'agent:claude:acp:1', 'claude', 'proj-1', 'vault-1', ?, ?)`,
      )
      .run(seat.record.id, now, now + 60_000);
    expect(setApiKeyOwner(seat.record.id, true)).toEqual({ ok: false, reason: "seat_key" });
    expect(storedRecord(seat.record.id)?.scopes).toEqual(["completions"]);
  });
});

describe("poolId and allowedModels bindings", () => {
  it("defaults to null, persists normalized bindings on create, and preserves them on reissue", () => {
    const plain = createApiKey({ name: "plain" });
    expect(plain.record.poolId).toBeNull();
    expect(plain.record.allowedModels).toBeNull();

    const bound = createApiKey({
      name: "indexer",
      poolId: "  1P-Only  ",
      allowedModels: [" anthropic/claude-haiku-4-5 ", "openai/gpt-5-mini", "anthropic/claude-haiku-4-5"],
    });
    expect(bound.record.poolId).toBe("1p-only");
    expect(bound.record.allowedModels).toEqual(["anthropic/claude-haiku-4-5", "openai/gpt-5-mini"]);
    expect(resolveApiKeyByToken(bound.token)).toMatchObject({
      id: bound.record.id,
      poolId: "1p-only",
      allowedModels: ["anthropic/claude-haiku-4-5", "openai/gpt-5-mini"],
    });

    const reissued = reissueApiKey(bound.record.id);
    expect(reissued?.record.poolId).toBe("1p-only");
    expect(reissued?.record.allowedModels).toEqual(["anthropic/claude-haiku-4-5", "openai/gpt-5-mini"]);
  });

  it("rejects invalid poolId, invalid or empty allowedModels, and non-completions or seat keys on create", () => {
    expect(() => createApiKey({ name: "x", poolId: "bad pool!" })).toThrow(/poolId/);
    expect(() => createApiKey({ name: "x", allowedModels: [] })).toThrow(/allowedModels/);
    expect(() => createApiKey({ name: "x", allowedModels: ["claude-haiku-4-5"] })).toThrow(/invalid model id/);
    const tooMany = Array.from({ length: MAX_API_KEY_ALLOWED_MODELS + 1 }, (_, i) => `openai/model-${i}`);
    expect(() => createApiKey({ name: "x", allowedModels: tooMany })).toThrow(/at most/);
    expect(() => createApiKey({ name: "mcp", scopes: ["mcp.read"], contactId: "c_1", poolId: "1p-only" })).toThrow(
      /plain completions keys/,
    );
    expect(() => createApiKey({ name: "hist", scopes: ["history.read"], allowedModels: ["openai/gpt-5"] })).toThrow(
      /plain completions keys/,
    );
    expect(() => createApiKey({ name: "seat", scopes: ["completions"], hash: "seat", poolId: "1p-only" })).toThrow(
      /plain completions keys/,
    );
  });

  it("updates and clears poolId and allowedModels on live completions keys and refuses other key kinds", () => {
    const created = createApiKey({ name: "service" });
    const first = updateApiKeyBinding(created.record.id, {
      poolId: "g1",
      allowedModels: ["anthropic/claude-sonnet-4-6"],
    });
    expect(first).toEqual({
      ok: true,
      record: expect.objectContaining({
        id: created.record.id,
        poolId: "g1",
        allowedModels: ["anthropic/claude-sonnet-4-6"],
      }),
    });

    // Updating only allowedModels preserves poolId.
    const second = updateApiKeyBinding(created.record.id, { allowedModels: null });
    expect(second).toEqual({
      ok: true,
      record: expect.objectContaining({ id: created.record.id, poolId: "g1", allowedModels: null }),
    });

    // Clearing poolId preserves allowedModels (null).
    const third = updateApiKeyBinding(created.record.id, { poolId: null });
    expect(third).toEqual({
      ok: true,
      record: expect.objectContaining({ id: created.record.id, poolId: null, allowedModels: null }),
    });

    expect(updateApiKeyBinding("ak_missing", { poolId: "g1" })).toEqual({ ok: false, reason: "not_live" });
    revokeApiKey(created.record.id);
    expect(updateApiKeyBinding(created.record.id, { poolId: "g1" })).toEqual({ ok: false, reason: "not_live" });

    const expired = createApiKey({ name: "exp", expiresAt: Date.now() + 1_000 });
    expect(updateApiKeyBinding(expired.record.id, { poolId: "g1" }, Date.now() + 2_000)).toEqual({
      ok: false,
      reason: "not_live",
    });

    const mcp = createApiKey({ name: "mcp", scopes: ["mcp.read"], contactId: "c_1" });
    expect(updateApiKeyBinding(mcp.record.id, { poolId: "g1" })).toEqual({
      ok: false,
      reason: "not_completions_key",
    });

    const service = createApiKey({ name: "reader", scopes: ["history.read"] });
    expect(updateApiKeyBinding(service.record.id, { poolId: "g1" })).toEqual({
      ok: false,
      reason: "not_completions_key",
    });

    const seat = createApiKey({ name: "seat", scopes: ["completions"], hash: "seat" });
    const now = Date.now();
    getPlayerOneDb()
      .prepare(
        `INSERT INTO seat_keys (key_id, claim_id, resource, session_key, agent_id, project_id, vault_item_id, created_at, expires_at)
         VALUES (?, 'claim-bind', 'harness:claude', 'agent:claude:acp:bind', 'claude', 'proj-1', 'vault-1', ?, ?)`,
      )
      .run(seat.record.id, now, now + 60_000);
    expect(updateApiKeyBinding(seat.record.id, { poolId: "g1" })).toEqual({ ok: false, reason: "seat_key" });
  });

  it("fails closed when stored allowed_models_json is non-array JSON", () => {
    const { record, token } = createApiKey({ name: "corrupt" });
    getPlayerOneDb()
      .prepare("UPDATE api_keys SET allowed_models_json = ? WHERE id = ?")
      .run(JSON.stringify({ model: "openai/gpt-5" }), record.id);
    expect(resolveApiKeyByToken(token)?.allowedModels).toEqual([]);
    expect(resolveLiveApiKeyById(record.id)?.allowedModels).toEqual([]);
  });

  it("counts only live non-seat keys bound to each pool", () => {
    const now = Date.now();
    createApiKey({ name: "unbound" });
    createApiKey({ name: "p1-a", poolId: "1p-only" });
    createApiKey({ name: "p1-b", poolId: "1p-only" });
    createApiKey({ name: "g1-a", poolId: "g1" });
    const revoked = createApiKey({ name: "rev", poolId: "1p-only" });
    revokeApiKey(revoked.record.id);
    createApiKey({ name: "exp", poolId: "g1", expiresAt: now - 10 });

    const counts = countLiveApiKeysByPool(now);
    expect(counts.get("1p-only")).toBe(2);
    expect(counts.get("g1")).toBe(1);
    expect(counts.size).toBe(2);
  });
});
