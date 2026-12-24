import { createHash, randomBytes } from "node:crypto";
import { normalizeAccountPoolId } from "../agents/routing/pools-store.js";
import { type ApiKeyScope, isApiKeyScope, isMcpScope } from "../canon/api-key-scopes.js";
import { MCP_CHANNEL_ID } from "../canon/channel-ids.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { apiKeyStandsForRequest } from "../seat-keys/gate.js";
import { parseProtocolProxyModel } from "./protocol-proxy-endpoints.js";

// Scoped runtime API keys for service HTTP endpoints. Tokens are
// shown in plaintext exactly once at creation; only the sha256/base64url hash
// persists in 1p.db (api_keys table, player-one-db/schema.ts).
//
// Tests point the store at a temp database via setPlayerOneDbPathForTests
// (player-one-db/database.ts). The 1p.db handle is shared, so a separate
// store-path override would be redundant and is deliberately not exported.

// The scope vocabulary is the canon's (`canon/api-key-scopes.ts`). Of the
// service scopes, `phone-line` is the key a telephony provider presents on
// /v1/chat/completions for one registered line (voice/telephony/lines.ts): the
// direct endpoint, which refuses every other scoped key, accepts this scope as
// a line and nothing else; the line row, not the key, says which agent
// answers. The MCP scopes open `/mcp` for a coding harness, which speaks as its
// own contact (private-repo/1p/plans/easy-mcp/PLAN.md).

export type ApiKeyRecord = {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  useCount: number;
  /** Whether the usage log may keep a short excerpt of this key's prompts (#430). */
  storePreview: boolean;
  /**
   * The contact a harness key speaks as, in orchestration.db (a soft
   * reference). Set on every key with MCP scopes, null on every other key.
   */
  contactId: string | null;
  /** Account pool id this model key bills exclusively, or null when unset (default behavior). */
  poolId: string | null;
  /** Explicit allowlist of canonical `provider/model` ids this model key may call, or null when unrestricted. */
  allowedModels: string[] | null;
};

export const API_KEY_TOKEN_PREFIX = "ek_";
export const HISTORY_READ_SERVICE_KEY_NAME = "search-indexer history reader";
export const MAX_API_KEY_ALLOWED_MODELS = 100;

/**
 * The contact channel a harness key's contact is filed under. Its address is
 * the key id, which is also how a Player One agent addresses the harness: the one
 * `mcp` channel id (`canon/channel-ids.ts`).
 */
export const MCP_KEY_CONTACT_CHANNEL = MCP_CHANNEL_ID;

/** Every key id starts with this; it is also how an agent tells a harness's address from a name. */
export const API_KEY_ID_PREFIX = "ak_";
const KEY_PREFIX_DISPLAY_LENGTH = 12;
const LAST_USED_WRITE_THROTTLE_MS = 60_000;

type ApiKeyRow = {
  id: string;
  name: string;
  key_prefix: string;
  scopes_json: string;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
  use_count: number;
  store_preview: number;
  contact_id: string | null;
  pool_id: string | null;
  allowed_models_json: string | null;
};

export function hashApiKey(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

/**
 * The domain a seat key's hash is taken in (`seat-keys/`). A seat key is
 * stored as `sha256("seat:" + token)`, never `sha256(token)`, so a resolver
 * that knows nothing of seat keys (an older image rolled back onto this 1p.db)
 * finds no row for its token and cannot let it in past the seat checks it does
 * not have. Only `resolveApiKeyByToken` here looks this form up, and only with
 * the gate's seat check.
 */
const SEAT_KEY_HASH_DOMAIN = "seat:";

export function hashSeatApiKey(token: string): string {
  return hashApiKey(`${SEAT_KEY_HASH_DOMAIN}${token}`);
}

export function generateApiKey(hash: ApiKeyHashDomain = "plain"): {
  token: string;
  keyPrefix: string;
  keyHash: string;
} {
  const token = `${API_KEY_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`; // secret-scan-ok
  return {
    token,
    keyPrefix: token.slice(0, KEY_PREFIX_DISPLAY_LENGTH),
    keyHash: hash === "seat" ? hashSeatApiKey(token) : hashApiKey(token),
  };
}

/** How a key's hash is stored: `plain` for every key but a seat key (`hashSeatApiKey`). */
export type ApiKeyHashDomain = "plain" | "seat";

function parseScopes(value: string): ApiKeyScope[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const items: unknown[] = parsed;
    return items.filter(isApiKeyScope);
  } catch {
    return [];
  }
}

function parseStoredPoolId(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

/**
 * Parse stored `allowed_models_json`. Fails closed: NULL means unrestricted (`null`),
 * while malformed or non-array stored data reads as an empty allowlist (`[]`) rather
 * than silently widening a restricted key to every model.
 */
function parseStoredAllowedModels(value: string | null | undefined): string[] | null {
  if (value === null || value === undefined) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry !== "string") {
        continue;
      }
      const qualified = parseProtocolProxyModel(entry);
      if (!qualified) {
        continue;
      }
      const canonical = `${qualified.provider}/${qualified.model}`;
      if (!seen.has(canonical)) {
        seen.add(canonical);
        out.push(canonical);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function normalizeApiKeyPoolIdInput(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  try {
    return normalizeAccountPoolId(value);
  } catch {
    throw new Error("poolId must be a valid account pool id or null");
  }
}

export function normalizeApiKeyAllowedModelsInput(value: unknown): string[] | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new Error("allowedModels must be a non-empty array of provider/model ids or null");
  }
  if (value.length === 0) {
    throw new Error("allowedModels must be a non-empty array of provider/model ids or null");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new Error("allowedModels entries must be qualified provider/model strings");
    }
    const parsed = parseProtocolProxyModel(entry);
    if (!parsed) {
      throw new Error(`invalid model id in allowedModels: ${JSON.stringify(entry)}`);
    }
    const canonical = `${parsed.provider}/${parsed.model}`;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  if (out.length > MAX_API_KEY_ALLOWED_MODELS) {
    throw new Error(`allowedModels may contain at most ${MAX_API_KEY_ALLOWED_MODELS} models`);
  }
  return out;
}

function isPlainCompletionsScopes(scopes: readonly ApiKeyScope[]): boolean {
  return (
    scopes.includes("completions") && scopes.every((scope) => scope === "completions" || scope === "completions.owner")
  );
}

function toRecord(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    scopes: parseScopes(row.scopes_json),
    createdAt: row.created_at,
    expiresAt: row.expires_at === null ? null : row.expires_at,
    revokedAt: row.revoked_at === null ? null : row.revoked_at,
    lastUsedAt: row.last_used_at === null ? null : row.last_used_at,
    useCount: row.use_count,
    storePreview: (row.store_preview ?? 1) === 1,
    contactId: row.contact_id ?? null,
    poolId: parseStoredPoolId(row.pool_id),
    allowedModels: parseStoredAllowedModels(row.allowed_models_json),
  };
}

/**
 * Why a set of scopes cannot be one key's, or null when it can.
 *
 * One key opens one surface: a key with any MCP scope carries only MCP scopes,
 * and `mcp.owner` (owner authority for the harness's chat turns) and `mcp.model`
 * (a `/model` message pins its chat's model) mean nothing without `mcp.chat`. The RPC asks this before minting anything; the store
 * asks it again as the backstop.
 */
export function describeApiKeyScopeProblem(scopes: readonly unknown[]): string | null {
  if (scopes.length === 0) {
    return "scopes must not be empty";
  }
  const unknown = scopes.find((scope) => !isApiKeyScope(scope));
  if (unknown !== undefined) {
    return `unknown API key scope: ${JSON.stringify(unknown)}`;
  }
  const mcp = scopes.filter(isMcpScope);
  if (mcp.length > 0 && mcp.length < scopes.length) {
    return "a key with MCP scopes carries only MCP scopes";
  }
  if (mcp.includes("mcp.owner") && !mcp.includes("mcp.chat")) {
    return "mcp.owner requires mcp.chat";
  }
  if (mcp.includes("mcp.model") && !mcp.includes("mcp.chat")) {
    return "mcp.model requires mcp.chat";
  }
  if (scopes.includes("completions.owner")) {
    if (!scopes.includes("completions")) {
      return "completions.owner requires completions";
    }
    if (scopes.some((scope) => scope !== "completions" && scope !== "completions.owner")) {
      return "completions.owner is only for completions keys";
    }
  }
  return null;
}

/** A fresh key id, for a caller that files something under it before the row exists. */
export function mintApiKeyId(): string {
  return `${API_KEY_ID_PREFIX}${randomBytes(16).toString("base64url")}`;
}

/**
 * `id` is for a caller that minted it first (`mintApiKeyId`) because something
 * else is filed under it before the row exists: a harness key's contact is
 * addressed by its key id. `contactId` is required exactly when the scopes are
 * MCP scopes, so a harness key can never exist without someone to speak as.
 */
export function createApiKey(input: {
  id?: string;
  name: string;
  scopes?: ApiKeyScope[];
  expiresAt?: number | null;
  contactId?: string | null;
  poolId?: string | null;
  allowedModels?: readonly string[] | null;
  /** `seat` for a seat key only: its hash is taken in the seat domain (`hashSeatApiKey`). */
  hash?: ApiKeyHashDomain;
}): {
  record: ApiKeyRecord;
  token: string;
} {
  const name = input.name.trim();
  if (!name) {
    throw new Error("name is required");
  }
  const scopes = input.scopes ?? ["completions"];
  const scopeProblem = describeApiKeyScopeProblem(scopes);
  if (scopeProblem) {
    throw new Error(scopeProblem);
  }
  const contactId = input.contactId?.trim() || null;
  const isMcpKey = scopes.some(isMcpScope);
  if (isMcpKey && !contactId) {
    throw new Error("a key with MCP scopes needs a contact");
  }
  if (!isMcpKey && contactId) {
    throw new Error("only a key with MCP scopes has a contact");
  }
  const poolId = normalizeApiKeyPoolIdInput(input.poolId);
  const allowedModels = normalizeApiKeyAllowedModelsInput(input.allowedModels);
  if ((poolId !== null || allowedModels !== null) && (!isPlainCompletionsScopes(scopes) || input.hash === "seat")) {
    throw new Error("poolId and allowedModels are only for plain completions keys");
  }
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0)) {
    throw new Error("expiresAt must be a positive integer ms epoch");
  }
  const id = input.id ?? mintApiKeyId();
  if (!id.startsWith(API_KEY_ID_PREFIX)) {
    throw new Error(`API key ids start with ${API_KEY_ID_PREFIX}`);
  }

  const { token, keyPrefix, keyHash } = generateApiKey(input.hash ?? "plain");
  const createdAt = Date.now();
  const allowedModelsJson = allowedModels ? JSON.stringify(allowedModels) : null;
  getPlayerOneDb()
    .prepare(
      `INSERT INTO api_keys
         (id, name, key_prefix, key_hash, scopes_json, created_at, expires_at, revoked_at, last_used_at, use_count,
          contact_id, pool_id, allowed_models_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?)`,
    )
    .run(
      id,
      name,
      keyPrefix,
      keyHash,
      JSON.stringify(scopes),
      createdAt,
      expiresAt,
      contactId,
      poolId,
      allowedModelsJson,
    );

  return {
    record: {
      id,
      name,
      keyPrefix,
      scopes,
      createdAt,
      expiresAt,
      revokedAt: null,
      lastUsedAt: null,
      useCount: 0,
      storePreview: true,
      contactId,
      poolId,
      allowedModels,
    },
    token,
  };
}

export type HistoryReadServiceApiKeyProvision =
  | { created: true; record: ApiKeyRecord; token: string }
  | { created: false; record: ApiKeyRecord; token?: string };

/**
 * Ensure the search indexer's dedicated history reader key exists. The raw
 * token is returned only when this call creates it, or when the deploy caller
 * supplies and proves the token it already owns.
 */
export function ensureHistoryReadServiceApiKey(
  input: {
    knownToken?: string;
    replaceUnproven?: boolean;
  } = {},
): HistoryReadServiceApiKeyProvision {
  const now = Date.now();
  const existing = listApiKeys().filter(
    (record) =>
      record.name === HISTORY_READ_SERVICE_KEY_NAME &&
      record.revokedAt === null &&
      (record.expiresAt === null || record.expiresAt > now) &&
      record.scopes.length === 1 &&
      record.scopes[0] === "history.read",
  );
  const knownToken = input.knownToken?.trim(); // secret-scan-ok: caller-supplied reference only
  const proven = knownToken ? resolveApiKeyByToken(knownToken) : null;
  const provenExisting = proven ? existing.find((record) => record.id === proven.id) : undefined;
  if (provenExisting) {
    if (input.replaceUnproven) {
      for (const record of existing) {
        if (record.id !== provenExisting.id) {
          revokeApiKey(record.id);
        }
      }
    }
    return {
      created: false,
      record: provenExisting,
      token: knownToken,
    };
  }
  if (existing.length > 0 && !input.replaceUnproven) {
    return { created: false, record: existing[0] };
  }
  if (input.replaceUnproven) {
    for (const record of existing) {
      revokeApiKey(record.id);
    }
  }
  const created = createApiKey({
    name: HISTORY_READ_SERVICE_KEY_NAME,
    scopes: ["history.read"],
  });
  return { created: true, ...created };
}

/** All keys, including revoked ones, newest first. Never exposes key_hash. */
export function listApiKeys(): ApiKeyRecord[] {
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT id, name, key_prefix, scopes_json, created_at, expires_at, revoked_at, last_used_at,
              use_count, store_preview, contact_id, pool_id, allowed_models_json
         FROM api_keys
        ORDER BY created_at DESC, id DESC`,
    )
    .all() as ApiKeyRow[];
  return rows.map(toRecord);
}

/**
 * A new secret for a live key, returned in plaintext once. The key keeps its
 * id, name, scopes, contact, expiry, created date and usage; only the hash and
 * the display prefix change, so the old secret stops resolving at once. For an
 * operator who has lost a key's secret: the store keeps only its hash, so the
 * old one can never be shown again. Returns null for an unknown, revoked or
 * expired key; a dead key is replaced, not revived.
 */
export function reissueApiKey(id: string, nowMs: number = Date.now()): { record: ApiKeyRecord; token: string } | null {
  const { token, keyPrefix, keyHash } = generateApiKey();
  const result = getPlayerOneDb()
    .prepare(
      `UPDATE api_keys
          SET key_hash = ?, key_prefix = ?
        WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
          AND id NOT IN (SELECT key_id FROM seat_keys)`,
    )
    .run(keyHash, keyPrefix, id, nowMs);
  if (Number(result.changes) === 0) {
    return null;
  }
  const record = resolveApiKeyByToken(token);
  return record ? { record, token } : null;
}

/** Sets revoked_at. Returns false when the id is unknown or already revoked. */
export function revokeApiKey(id: string): boolean {
  const result = getPlayerOneDb()
    .prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .run(Date.now(), id);
  return Number(result.changes) > 0;
}

/**
 * Resolves a presented bearer token to its key record. Fails closed: unknown,
 * wrong-prefix, revoked and expired tokens all return null, as does any
 * storage error — a lookup failure must never authenticate. A seat key
 * (`seat-keys/`) also returns null once its harness session no longer allows
 * it, and a machine seat's key an older build made always does
 * (`apiKeyStandsForRequest`): every route that takes a key resolves it here, so
 * that is checked on every request.
 */
export function resolveApiKeyByToken(token: string): ApiKeyRecord | null {
  if (!token.startsWith(API_KEY_TOKEN_PREFIX)) {
    return null;
  }
  try {
    const select = getPlayerOneDb().prepare(
      `SELECT id, name, key_prefix, scopes_json, created_at, expires_at, revoked_at, last_used_at,
              use_count, store_preview, contact_id, pool_id, allowed_models_json
         FROM api_keys
        WHERE key_hash = ?`,
    );
    const plain = select.get(hashApiKey(token)) as ApiKeyRow | undefined;
    // A key found only by its seat-domain hash is a seat key, and must have its seat.
    const row = plain ?? (select.get(hashSeatApiKey(token)) as ApiKeyRow | undefined);
    if (!row) {
      return null;
    }
    if (row.revoked_at !== null) {
      return null;
    }
    const now = Date.now();
    if (row.expires_at !== null && row.expires_at <= now) {
      return null;
    }
    if (!apiKeyStandsForRequest(row.id, now, { mustBeSeat: plain === undefined })) {
      return null;
    }
    return toRecord(row);
  } catch {
    return null;
  }
}

/**
 * Whether `token` is a seat key's, live or not: its seat-domain hash names a
 * row. For the auth path's failure counter (`gateway/auth.ts`), so a harness
 * still presenting a seat key that has ended does not lock every key at its
 * address out. Fails closed to false: an unknown token, or a storage error,
 * counts as a failure as before.
 */
export function isKnownSeatKeyToken(token: string): boolean {
  if (!token.startsWith(API_KEY_TOKEN_PREFIX)) {
    return false;
  }
  try {
    return (
      getPlayerOneDb().prepare("SELECT 1 FROM api_keys WHERE key_hash = ?").get(hashSeatApiKey(token)) !== undefined
    );
  } catch {
    return false;
  }
}

/**
 * Turn the usage log's prompt excerpt on or off for one key.
 *
 * The counts, the cost and the prompt hash are unaffected: this controls only
 * whether a readable fragment of the request is kept. Turning it off stops new
 * excerpts; existing rows age out with the retention window.
 */
export function setApiKeyStorePreview(id: string, storePreview: boolean): boolean {
  const result = getPlayerOneDb()
    .prepare("UPDATE api_keys SET store_preview = ? WHERE id = ?")
    .run(storePreview ? 1 : 0, id);
  return Number(result.changes) > 0;
}

export type SetApiKeyOwnerResult =
  | { ok: true; record: ApiKeyRecord }
  | { ok: false; reason: "not_live" | "seat_key" | "not_completions_key" };

/**
 * Turn the owner switch (`completions.owner`) on or off for a live plain model
 * key (`completions`, T-1208). Refuses seat keys, revoked or expired keys, MCP
 * keys and runtime service keys (`history.read`, `phone-line`). Takes effect
 * immediately on the next request because callers read the live row.
 */
export function setApiKeyOwner(id: string, owner: boolean, nowMs: number = Date.now()): SetApiKeyOwnerResult {
  const db = getPlayerOneDb();
  const isSeat = db.prepare("SELECT 1 FROM seat_keys WHERE key_id = ?").get(id) !== undefined;
  if (isSeat) {
    return { ok: false, reason: "seat_key" };
  }
  const row = db
    .prepare(
      `SELECT id, name, key_prefix, scopes_json, created_at, expires_at, revoked_at, last_used_at,
              use_count, store_preview, contact_id, pool_id, allowed_models_json
         FROM api_keys
        WHERE id = ?`,
    )
    .get(id) as ApiKeyRow | undefined;
  if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= nowMs)) {
    return { ok: false, reason: "not_live" };
  }
  if (!apiKeyStandsForRequest(row.id, nowMs)) {
    return { ok: false, reason: "not_live" };
  }
  const scopes = parseScopes(row.scopes_json);
  if (!isPlainCompletionsScopes(scopes)) {
    return { ok: false, reason: "not_completions_key" };
  }
  const nextScopes: ApiKeyScope[] = owner ? ["completions", "completions.owner"] : ["completions"];
  const nextScopesJson = JSON.stringify(nextScopes);
  const result = db
    .prepare(
      `UPDATE api_keys
          SET scopes_json = ?
        WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
          AND id NOT IN (SELECT key_id FROM seat_keys)`,
    )
    .run(nextScopesJson, id, nowMs);
  if (Number(result.changes) === 0) {
    return { ok: false, reason: "not_live" };
  }
  return { ok: true, record: toRecord({ ...row, scopes_json: nextScopesJson }) };
}

export type UpdateApiKeyBindingResult =
  | { ok: true; record: ApiKeyRecord }
  | { ok: false; reason: "not_live" | "seat_key" | "not_completions_key" };

/**
 * Update the optional account pool binding and/or model allowlist of a live plain
 * completions key. Refuses seat keys, revoked or expired keys, MCP keys and
 * runtime service keys. Takes effect immediately on the next request.
 */
export function updateApiKeyBinding(
  id: string,
  patch: {
    poolId?: string | null;
    allowedModels?: readonly string[] | null;
  },
  nowMs: number = Date.now(),
): UpdateApiKeyBindingResult {
  const hasPoolPatch = "poolId" in patch && patch.poolId !== undefined;
  const hasModelsPatch = "allowedModels" in patch && patch.allowedModels !== undefined;
  const normalizedPoolId = hasPoolPatch ? normalizeApiKeyPoolIdInput(patch.poolId) : undefined;
  const normalizedAllowedModels = hasModelsPatch ? normalizeApiKeyAllowedModelsInput(patch.allowedModels) : undefined;

  const db = getPlayerOneDb();
  const isSeat = db.prepare("SELECT 1 FROM seat_keys WHERE key_id = ?").get(id) !== undefined;
  if (isSeat) {
    return { ok: false, reason: "seat_key" };
  }
  const row = db
    .prepare(
      `SELECT id, name, key_prefix, scopes_json, created_at, expires_at, revoked_at, last_used_at,
              use_count, store_preview, contact_id, pool_id, allowed_models_json
         FROM api_keys
        WHERE id = ?`,
    )
    .get(id) as ApiKeyRow | undefined;
  if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= nowMs)) {
    return { ok: false, reason: "not_live" };
  }
  if (!apiKeyStandsForRequest(row.id, nowMs)) {
    return { ok: false, reason: "not_live" };
  }
  const scopes = parseScopes(row.scopes_json);
  if (!isPlainCompletionsScopes(scopes)) {
    return { ok: false, reason: "not_completions_key" };
  }
  const nextPoolId = hasPoolPatch ? (normalizedPoolId ?? null) : row.pool_id;
  const nextAllowedModelsJson = hasModelsPatch
    ? normalizedAllowedModels
      ? JSON.stringify(normalizedAllowedModels)
      : null
    : row.allowed_models_json;
  const result = db
    .prepare(
      `UPDATE api_keys
          SET pool_id = ?, allowed_models_json = ?
        WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
          AND id NOT IN (SELECT key_id FROM seat_keys)`,
    )
    .run(nextPoolId, nextAllowedModelsJson, id, nowMs);
  if (Number(result.changes) === 0) {
    return { ok: false, reason: "not_live" };
  }
  return {
    ok: true,
    record: toRecord({ ...row, pool_id: nextPoolId, allowed_models_json: nextAllowedModelsJson }),
  };
}

/**
 * Count live non-seat API keys bound to each account pool id using the partial
 * index on `api_keys(pool_id)`.
 */
export function countLiveApiKeysByPool(nowMs: number = Date.now()): Map<string, number> {
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT lower(trim(pool_id)) AS pool_id, COUNT(*) AS count
         FROM api_keys
        WHERE pool_id IS NOT NULL
          AND trim(pool_id) <> ''
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND id NOT IN (SELECT key_id FROM seat_keys)
        GROUP BY lower(trim(pool_id))`,
    )
    .all(nowMs) as Array<{ pool_id: string; count: number }>;
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.pool_id) {
      counts.set(row.pool_id, Number(row.count) || 0);
    }
  }
  return counts;
}

/**
 * List live non-seat API keys bound to one account pool id, ordered
 * deterministically by name then id. Matches `countLiveApiKeysByPool`.
 */
export function listLiveApiKeysByPool(poolId: string, nowMs: number = Date.now()): ApiKeyRecord[] {
  const normalized = poolId.trim().toLowerCase();
  if (!normalized) {
    return [];
  }
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT id, name, key_prefix, scopes_json, created_at, expires_at, revoked_at, last_used_at,
              use_count, store_preview, contact_id, pool_id, allowed_models_json
         FROM api_keys
        WHERE lower(trim(pool_id)) = ?
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND id NOT IN (SELECT key_id FROM seat_keys)
        ORDER BY name COLLATE NOCASE ASC, id ASC`,
    )
    .all(normalized, nowMs) as ApiKeyRow[];
  return rows.map(toRecord);
}

/**
 * Best-effort usage metering for the proxy hot path. use_count increments on
 * every call; last_used_at is written at most once per 60s per key (stale
 * window inclusive) to avoid a row write per request. Callers should treat
 * this as fire-and-forget — a metering failure must not fail a request.
 */
export function touchApiKeyUsage(id: string, nowMs: number = Date.now()): void {
  getPlayerOneDb()
    .prepare(
      `UPDATE api_keys
          SET use_count = use_count + 1,
              last_used_at = CASE
                WHEN last_used_at IS NULL OR last_used_at <= ? THEN ?
                ELSE last_used_at
              END
        WHERE id = ?`,
    )
    .run(nowMs - LAST_USED_WRITE_THROTTLE_MS, nowMs, id);
}

export type StrictApiKeyReadResult =
  | { status: "live"; record: ApiKeyRecord }
  | { status: "inactive" }
  | { status: "absent" };

/**
 * Strict variant of `resolveLiveApiKeyById` for policy enforcement on keys that
 * have already authenticated: propagates storage/SQLite errors rather than
 * collapsing them into `null`, and distinguishes an existing revoked/expired
 * key (`"inactive"`) from an absent row (`"absent"`).
 */
export function readLiveApiKeyByIdStrict(id: string, nowMs: number = Date.now()): StrictApiKeyReadResult {
  const row = getPlayerOneDb()
    .prepare(
      `SELECT id, name, key_prefix, scopes_json, created_at, expires_at, revoked_at, last_used_at,
            use_count, store_preview, contact_id, pool_id, allowed_models_json
         FROM api_keys
        WHERE id = ?`,
    )
    .get(id) as ApiKeyRow | undefined;
  if (!row) {
    return { status: "absent" };
  }
  if (row.revoked_at !== null) {
    return { status: "inactive" };
  }
  if (row.expires_at !== null && row.expires_at <= nowMs) {
    return { status: "inactive" };
  }
  if (!apiKeyStandsForRequest(row.id, nowMs)) {
    return { status: "inactive" };
  }
  return { status: "live", record: toRecord(row) };
}

/**
 * The key with this id, when it is live: not revoked and not expired. Fails
 * closed like `resolveApiKeyByToken`: an unknown, revoked or expired id and any
 * storage error all answer null. For a caller that holds a key's id rather
 * than its token, such as a queued harness turn asking whether the owner
 * switch still stands (`gateway/mcp-owner-delegation.ts`), so revoking a key
 * also covers what it queued. A seat key whose seat no longer allows it is not
 * live either.
 */
export function resolveLiveApiKeyById(id: string, nowMs: number = Date.now()): ApiKeyRecord | null {
  try {
    const result = readLiveApiKeyByIdStrict(id, nowMs);
    return result.status === "live" ? result.record : null;
  } catch {
    return null;
  }
}
