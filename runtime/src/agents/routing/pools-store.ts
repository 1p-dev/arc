/**
 * Unified Account Pools (`account_pools`) and Agent Pool Bindings (`agent_pools`)
 * stored in `routing.db`.
 *
 * Phase 1 lands these tables and the built-in `Default Pool` additively while
 * keeping legacy `providerOrder` and per-provider `accountOrder` intact.
 */

import { HARNESS_IDS } from "../../canon/harnesses/types.js";
import { parseMachineSignInRef } from "../../canon/machine-sign-in.js";
import { isRoutingKind, type RoutingKind } from "../../canon/routing-kinds.js";
import { PLACEMENT_STRATEGIES, type PlacementStrategy } from "../auth-profiles/placer.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import {
  isPoolFenceSeen,
  isRoutingStoreAvailable,
  isRoutingStorePoolsLost,
  observePoolFence,
} from "./pool-fence-seen.js";
import { openRoutingStoreHandle, readRoutingTable } from "./store.js";

export const DEFAULT_ACCOUNT_POOL_ID = "default";
export const DEFAULT_ACCOUNT_POOL_NAME = "Default Pool";
export const UNREADABLE_ACCOUNT_POOL_ID = "__unreadable__";

/**
 * True when `poolId` names a non-default or unreadable pool that acts as a hard
 * payer fence (no `outside` accounts, no managed-infra/env fallback, fail closed
 * when missing/empty/unreadable).
 */
export function isHardPoolFenceId(poolId: string | undefined): boolean {
  const normalized = poolId?.trim().toLowerCase();
  return Boolean(normalized && normalized !== DEFAULT_ACCOUNT_POOL_ID);
}

/**
 * Whether a pool's own list fences which accounts a chat on it may use (D-1207): every named pool, and Default once its
 * row exists. Before any pool exists, or when `routing.db` cannot open (the Arc Manager's degrade ruling,
 * `pool-payer-fence.test.ts`), Default is no fence and every account serves.
 */
export function isPoolListFenced(poolId: string | undefined): boolean {
  if (isHardPoolFenceId(poolId)) {
    return true;
  }
  if (!isRoutingStoreAvailable()) {
    return isPoolFenceSeen();
  }
  try {
    return readAccountPool(DEFAULT_ACCOUNT_POOL_ID) !== undefined;
  } catch {
    return isPoolFenceSeen();
  }
}

const POOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/;

export type AccountPoolStrategy =
  | { kind: "inherit" }
  | { kind: "profile"; profileId: string }
  | { kind: "auto"; models?: string[] };

/** Native Arc execution id when narrowing a pool's allowed harnesses. */
export const POOL_NATIVE_HARNESS_ID = "arc";

/** Every valid harness id that may appear in a pool's `allowedHarnesses` restriction. */
export const POOL_HARNESS_IDS = [POOL_NATIVE_HARNESS_ID, ...HARNESS_IDS] as const;
export type PoolHarnessId = (typeof POOL_HARNESS_IDS)[number];

/** True when `value` is a canonical pool harness id (`"arc"` or a built-in `HarnessId`). */
export function isPoolHarnessId(value: unknown): value is PoolHarnessId {
  return typeof value === "string" && (POOL_HARNESS_IDS as readonly string[]).includes(value);
}

/** Fail-closed policy interpretation of a pool's `allowedHarnesses` restriction. */
export type PoolAllowedHarnessesPolicy =
  | { mode: "all-compatible" }
  | { mode: "restricted"; harnesses: readonly PoolHarnessId[] }
  | { mode: "invalid"; reason: string };

export type AccountPool = {
  /** Stable id: "default" for the built-in Default Pool; generated slug/id for user-created pools. */
  id: string;
  /** Default display name ("Default Pool", "Pool #2", ...) — optionally renamed by the user. */
  name: string;
  /** Built-in Default Pool cannot be deleted. It is an ordinary pool: an account belongs to it only when added to it (D-1207). */
  isDefault: boolean;
  /** Flat ordered list of account profileIds (direct and via-adapter accounts freely interleaved). */
  accountOrder: string[];
  /** Optional per-pool capability switches (any of the RoutingKinds). */
  disabledKinds?: Partial<Record<RoutingKind, true>>;
  /** Optional model-selection strategy when work runs in this pool. */
  strategy: AccountPoolStrategy;
  /** Optional per-pool account placement strategy override; undefined inherits install-wide `auth.placement.strategy`. */
  placement?: PlacementStrategy;
  /**
   * Ordered list of machine sign-in account ids referenced by this pool (`<provider>:<nodeId>[~<home>]`).
   * Kept strictly out of `accountOrder`: machine sign-ins belong to their machine, never the routed account list.
   */
  harnessSignInRefs?: string[];
  /**
   * Optional exact set of permitted harness ids (`"arc"` or a built-in `HarnessId`).
   * Absent (`undefined`, without `allowedHarnessesError`) means all compatible harnesses are permitted.
   */
  allowedHarnesses?: PoolHarnessId[];
  /**
   * Present when stored `allowed_harnesses_json` was empty, contained unknown/invalid ids, or was unreadable.
   * Always paired with `allowedHarnesses: []` so downstream readers fail closed and never treat it as "all compatible".
   */
  allowedHarnessesError?: string;
  /** Present when stored `harness_sign_in_refs_json` was unreadable or contained invalid entries. */
  harnessSignInRefsError?: string;
};

/**
 * Input shape for `writeAccountPool`: three-valued for `harnessSignInRefs` and `allowedHarnesses` so existing writers
 * (and older clients) that omit either field leave the stored column byte-for-byte untouched:
 * - `undefined` (omitted): keep stored column untouched (`NULL` on insert).
 * - `null`: clear stored column to `NULL`.
 * - array: validate strictly and overwrite stored column.
 */
export type AccountPoolWrite = Omit<
  AccountPool,
  "harnessSignInRefs" | "allowedHarnesses" | "allowedHarnessesError" | "harnessSignInRefsError"
> & {
  harnessSignInRefs?: string[] | null;
  allowedHarnesses?: PoolHarnessId[] | null;
  /** Read-only diagnostic carried when spreading an `AccountPool`; never written to SQLite. */
  allowedHarnessesError?: string;
  /** Read-only diagnostic carried when spreading an `AccountPool`; never written to SQLite. */
  harnessSignInRefsError?: string;
};

type AccountPoolRow = {
  id: string;
  name: string;
  is_default: number;
  account_order_json: string;
  disabled_kinds_json: string | null;
  strategy_json: string;
  placement?: string | null;
  harness_sign_in_refs_json?: string | null;
  allowed_harnesses_json?: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate and normalize a pool ID at write boundaries. */
export function normalizeAccountPoolId(value: unknown): string {
  const trimmed = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!trimmed || !POOL_ID_PATTERN.test(trimmed)) {
    throw new Error("invalid_account_pool_id");
  }
  return trimmed;
}

/** Deduplicate and trim an ordered list of profile IDs, preserving first occurrence. */
export function normalizeAccountPoolOrder(accountOrder: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of accountOrder) {
    if (typeof entry !== "string") {
      continue;
    }
    const id = entry.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Keep only valid RoutingKind keys set to `true`; returns undefined when none are disabled. */
export function normalizeAccountPoolDisabledKinds(value: unknown): Partial<Record<RoutingKind, true>> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const out: Partial<Record<RoutingKind, true>> = {};
  let count = 0;
  for (const [key, flag] of Object.entries(value)) {
    if (flag === true && isRoutingKind(key)) {
      out[key] = true;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

/** Validate a pool strategy strictly for write boundaries; throws on malformed shapes. */
export function normalizeAccountPoolStrategy(value: unknown): AccountPoolStrategy {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new Error("invalid_account_pool_strategy");
  }
  if (value.kind === "inherit") {
    return { kind: "inherit" };
  }
  if (value.kind === "profile") {
    const profileId = typeof value.profileId === "string" ? value.profileId.trim() : "";
    if (!profileId) {
      throw new Error("invalid_account_pool_strategy_profile");
    }
    return { kind: "profile", profileId };
  }
  if (value.kind === "auto") {
    if (value.models === undefined) {
      return { kind: "auto" };
    }
    if (!Array.isArray(value.models)) {
      throw new Error("invalid_account_pool_strategy_models");
    }
    const models = normalizeAccountPoolOrder(value.models);
    return models.length > 0 ? { kind: "auto", models } : { kind: "auto" };
  }
  throw new Error("invalid_account_pool_strategy");
}

function parseStoredStrategy(raw: string): AccountPoolStrategy {
  try {
    return normalizeAccountPoolStrategy(JSON.parse(raw));
  } catch {
    return { kind: "inherit" };
  }
}

function parseStoredAccountOrder(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeAccountPoolOrder(parsed) : [];
  } catch {
    return [];
  }
}

function parseStoredDisabledKinds(raw: string | null): Partial<Record<RoutingKind, true>> | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return normalizeAccountPoolDisabledKinds(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** Validate and normalize an optional per-pool placement strategy (`null`/`undefined` = inherit install-wide). */
export function normalizeAccountPoolPlacement(value: unknown): PlacementStrategy | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("invalid_account_pool_placement");
  }
  const normalized = value.trim().toLowerCase();
  if ((PLACEMENT_STRATEGIES as readonly string[]).includes(normalized)) {
    return normalized as PlacementStrategy;
  }
  throw new Error("invalid_account_pool_placement");
}

function parseStoredPlacement(raw: string | null | undefined): PlacementStrategy | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return normalizeAccountPoolPlacement(raw);
  } catch {
    return undefined;
  }
}

/**
 * Strictly validate and deduplicate an ordered list of machine sign-in account ids at write boundaries.
 * Accepts `undefined` or `null` (clears to none) or an array of canonical `<provider>:<nodeId>[~<home>]` ids.
 * Rejects non-strings, objects/credentials, virtual `:via:` ids, ordinary accounts, invalid node ids, and invalid homes.
 */
export function normalizeAccountPoolHarnessSignInRefs(value: unknown): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("invalid_account_pool_harness_sign_in_refs: expected an array of machine sign-in account ids");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    const parsed = parseMachineSignInRef(entry);
    if (!parsed) {
      throw new Error(
        "invalid_account_pool_harness_sign_in_refs: every entry must be a valid machine sign-in account id (<provider>:<nodeId>[~<home>])",
      );
    }
    if (!seen.has(parsed.profileId)) {
      seen.add(parsed.profileId);
      out.push(parsed.profileId);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Strictly validate an optional pool `allowedHarnesses` restriction at write boundaries.
 * `undefined` or `null` clears the restriction ("all compatible").
 * An empty array, non-array, non-string element, or unknown harness id is refused (empty is never treated as "all").
 */
export function normalizeAccountPoolAllowedHarnesses(value: unknown): PoolHarnessId[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("invalid_account_pool_allowed_harnesses: expected a non-empty array of harness ids or null");
  }
  if (value.length === 0) {
    throw new Error(
      "invalid_account_pool_allowed_harnesses: empty list is not allowed (pass null to allow all compatible harnesses)",
    );
  }
  const seen = new Set<PoolHarnessId>();
  const out: PoolHarnessId[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new Error("invalid_account_pool_allowed_harnesses: every entry must be a harness id string");
    }
    const normalized = entry.trim().toLowerCase();
    if (!isPoolHarnessId(normalized)) {
      throw new Error(
        `invalid_account_pool_allowed_harnesses: unknown harness id "${entry}" (expected one of ${POOL_HARNESS_IDS.join(", ")})`,
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function parseStoredHarnessSignInRefs(raw: string | null | undefined): {
  refs?: string[];
  error?: string;
} {
  if (raw === null || raw === undefined) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { refs: [], error: "Stored harnessSignInRefs is unreadable JSON." };
  }
  if (!Array.isArray(parsed)) {
    return { refs: [], error: "Stored harnessSignInRefs is not a list." };
  }
  const seen = new Set<string>();
  const refs: string[] = [];
  let invalidCount = 0;
  for (const entry of parsed) {
    // On READ validate shape only: dynamically registered machine sign-in providers may not be loaded yet,
    // and a stored ref for an unloaded provider must still read back (as unavailable) rather than blanking the list.
    const valid = parseMachineSignInRef(entry, { requireRegisteredProvider: false });
    if (!valid) {
      invalidCount += 1;
      continue;
    }
    if (!seen.has(valid.profileId)) {
      seen.add(valid.profileId);
      refs.push(valid.profileId);
    }
  }
  if (invalidCount > 0) {
    return {
      refs,
      error: `Stored harnessSignInRefs contains ${invalidCount} invalid reference(s).`,
    };
  }
  return refs.length > 0 ? { refs } : {};
}

function parseStoredAllowedHarnesses(raw: string | null | undefined): {
  allowedHarnesses?: PoolHarnessId[];
  error?: string;
} {
  if (raw === null || raw === undefined) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      allowedHarnesses: [],
      error: "Stored allowedHarnesses is unreadable JSON; failing closed instead of treating it as all compatible.",
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      allowedHarnesses: [],
      error:
        "Stored allowedHarnesses is not a list of harness ids; failing closed instead of treating it as all compatible.",
    };
  }
  if (parsed.length === 0) {
    return {
      allowedHarnesses: [],
      error: "Stored allowedHarnesses list is empty; empty never means all compatible.",
    };
  }
  const seen = new Set<PoolHarnessId>();
  const out: PoolHarnessId[] = [];
  const invalid: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "string") {
      invalid.push(String(entry));
      continue;
    }
    const normalized = entry.trim().toLowerCase();
    if (!isPoolHarnessId(normalized)) {
      invalid.push(entry.trim() || "(empty)");
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  if (invalid.length > 0) {
    return {
      allowedHarnesses: [],
      error: `Stored allowedHarnesses contains unknown or invalid harness id(s): ${invalid.join(", ")}; failing closed instead of treating it as all compatible.`,
    };
  }
  return { allowedHarnesses: out };
}

/**
 * Resolve a pool's `allowedHarnesses` fail-closed:
 * - Absent (and no stored error) -> `{ mode: "all-compatible" }`
 * - Non-empty valid list -> `{ mode: "restricted", harnesses }`
 * - Empty list, unknown id, or stored read error -> `{ mode: "invalid", reason }` (never `"all-compatible"`).
 */
export function resolvePoolAllowedHarnessesPolicy(
  pool: Pick<AccountPool, "allowedHarnesses" | "allowedHarnessesError">,
): PoolAllowedHarnessesPolicy {
  if (pool.allowedHarnessesError) {
    return { mode: "invalid", reason: pool.allowedHarnessesError };
  }
  if (pool.allowedHarnesses === undefined) {
    return { mode: "all-compatible" };
  }
  try {
    const normalized = normalizeAccountPoolAllowedHarnesses(pool.allowedHarnesses);
    if (!normalized || normalized.length === 0) {
      return {
        mode: "invalid",
        reason: "Allowed harnesses list is empty; empty never means all compatible.",
      };
    }
    return { mode: "restricted", harnesses: normalized };
  } catch (err) {
    return {
      mode: "invalid",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function rowToAccountPool(row: AccountPoolRow): AccountPool {
  const disabledKinds = parseStoredDisabledKinds(row.disabled_kinds_json);
  const placement = parseStoredPlacement(row.placement);
  const signInRefs = parseStoredHarnessSignInRefs(row.harness_sign_in_refs_json);
  const allowed = parseStoredAllowedHarnesses(row.allowed_harnesses_json);
  return {
    id: row.id,
    name: row.name,
    isDefault: row.id === DEFAULT_ACCOUNT_POOL_ID || row.is_default === 1,
    accountOrder: parseStoredAccountOrder(row.account_order_json),
    ...(disabledKinds ? { disabledKinds } : {}),
    strategy: parseStoredStrategy(row.strategy_json),
    ...(placement ? { placement } : {}),
    ...(signInRefs.refs !== undefined ? { harnessSignInRefs: signInRefs.refs } : {}),
    ...(signInRefs.error ? { harnessSignInRefsError: signInRefs.error } : {}),
    ...(allowed.allowedHarnesses !== undefined ? { allowedHarnesses: allowed.allowedHarnesses } : {}),
    ...(allowed.error ? { allowedHarnessesError: allowed.error } : {}),
  };
}

function providerPrefixOfProfileId(profileId: string): string | undefined {
  const colon = profileId.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const raw = profileId.slice(0, colon).trim();
  return raw ? normalizeProviderIdForAuth(raw) : undefined;
}

/**
 * Derive provider tie-break order from the first occurrence of each provider in
 * a pool's flat `accountOrder`. Direct profiles (`<provider>:<slug>`) and
 * adapter profiles (`<upstreamProvider>:via:<adapter>:<prefix>`) both carry the
 * upstream provider before the first colon; callers with a profile store may
 * pass `resolveProvider` to cover legacy profile IDs with no colon.
 */
export function deriveProviderOrderFromPool(
  accountOrder: readonly string[],
  resolveProvider?: (profileId: string) => string | undefined,
): string[] {
  const seen = new Set<string>();
  const providers: string[] = [];
  for (const rawId of accountOrder) {
    const profileId = rawId.trim();
    if (!profileId) {
      continue;
    }
    const resolved = resolveProvider?.(profileId)?.trim();
    const provider = resolved ? normalizeProviderIdForAuth(resolved) : providerPrefixOfProfileId(profileId);
    if (!provider || seen.has(provider)) {
      continue;
    }
    seen.add(provider);
    providers.push(provider);
  }
  return providers;
}

/**
 * Build the flat `Default Pool` account order from legacy `providerOrder`,
 * per-provider `accountOrder`, and any additional connected profile IDs.
 * Pure helper; does not mutate any legacy store.
 */
export function buildDefaultPoolAccountOrder(params: {
  providerOrder?: readonly string[];
  accountOrderByProvider?: Readonly<Record<string, readonly string[]>>;
  allProfileIds?: readonly string[];
  resolveProvider?: (profileId: string) => string | undefined;
}): string[] {
  const normalizedByProvider = new Map<string, string[]>();
  for (const [providerKey, list] of Object.entries(params.accountOrderByProvider ?? {})) {
    const provider = normalizeProviderIdForAuth(providerKey);
    if (!provider) {
      continue;
    }
    const bucket = normalizedByProvider.get(provider) ?? [];
    for (const id of normalizeAccountPoolOrder(list)) {
      if (!bucket.includes(id)) {
        bucket.push(id);
      }
    }
    normalizedByProvider.set(provider, bucket);
  }

  const allProfiles = normalizeAccountPoolOrder(params.allProfileIds ?? []);
  const profilesByProvider = new Map<string, string[]>();
  for (const id of allProfiles) {
    const resolved = params.resolveProvider?.(id)?.trim();
    const provider = resolved ? normalizeProviderIdForAuth(resolved) : providerPrefixOfProfileId(id);
    if (!provider) {
      continue;
    }
    const bucket = profilesByProvider.get(provider) ?? [];
    bucket.push(id);
    profilesByProvider.set(provider, bucket);
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const append = (ids: readonly string[] | undefined): void => {
    if (!ids) {
      return;
    }
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  };

  const orderedProviders = new Set<string>();
  for (const rawProvider of params.providerOrder ?? []) {
    const provider = normalizeProviderIdForAuth(rawProvider);
    if (!provider || orderedProviders.has(provider)) {
      continue;
    }
    orderedProviders.add(provider);
    append(normalizedByProvider.get(provider));
    append(profilesByProvider.get(provider));
  }

  for (const [provider, ids] of normalizedByProvider) {
    if (!orderedProviders.has(provider)) {
      append(ids);
      append(profilesByProvider.get(provider));
    }
  }

  append(allProfiles);
  return out;
}

// ── account_pools CRUD ──────────────────────────────────────────────────────

/** List all account pools, built-in Default Pool first. Empty when the store is unavailable. */
export function listAccountPools(): AccountPool[] {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return [];
  }
  const rows = handle
    .stmt(
      `SELECT id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, placement, harness_sign_in_refs_json, allowed_harnesses_json
       FROM account_pools
       ORDER BY is_default DESC, position ASC, created_at ASC, id ASC`,
    )
    .all() as AccountPoolRow[];
  return rows.map(rowToAccountPool);
}

/** Point-read one account pool by ID. Undefined when absent or store unavailable. */
export function readAccountPool(id: string): AccountPool | undefined {
  const normalizedId = id.trim().toLowerCase();
  if (!normalizedId) {
    return undefined;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return undefined;
  }
  const row = handle
    .stmt(
      `SELECT id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, placement, harness_sign_in_refs_json, allowed_harnesses_json
       FROM account_pools
       WHERE id = ?`,
    )
    .get(normalizedId) as AccountPoolRow | undefined;
  return row ? rowToAccountPool(row) : undefined;
}

/** Point-read the built-in Default Pool. */
export function readDefaultAccountPool(): AccountPool | undefined {
  return readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
}

/**
 * Create or update an account pool atomically.
 * Enforces built-in default invariants: `id === "default"` is always default,
 * and non-default IDs can never claim `isDefault: true`.
 *
 * Three-valued semantics for `harnessSignInRefs` and `allowedHarnesses`:
 * - `undefined` (omitted): leaves the stored column byte-for-byte untouched (`NULL` on insert).
 * - `null`: clears the stored column to `NULL`.
 * - array: validates strictly and overwrites the stored column.
 * Spreading a read `AccountPool` with a read error (`allowedHarnessesError` / `harnessSignInRefsError`) also leaves
 * the raw stored column byte-for-byte untouched so unrelated updates never overwrite or repair corrupt values.
 */
export function writeAccountPool(pool: AccountPoolWrite, opts?: { position?: number; now?: number }): AccountPool {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const id = normalizeAccountPoolId(pool.id);
  const name = typeof pool.name === "string" ? pool.name.trim() : "";
  if (!name) {
    throw new Error("account_pool_name_required");
  }
  const isDefault = id === DEFAULT_ACCOUNT_POOL_ID;
  const accountOrder = normalizeAccountPoolOrder(Array.isArray(pool.accountOrder) ? pool.accountOrder : []);
  const disabledKinds = normalizeAccountPoolDisabledKinds(pool.disabledKinds);
  const strategy = normalizeAccountPoolStrategy(pool.strategy);
  const placement = normalizeAccountPoolPlacement(pool.placement);

  // Determine three-valued intent for `harnessSignInRefs` before opening the write transaction.
  let harnessSignInRefsMode: "keep" | "clear" | "set";
  let nextHarnessSignInRefs: string[] | undefined;
  if (pool.harnessSignInRefs === undefined) {
    harnessSignInRefsMode = "keep";
  } else if (pool.harnessSignInRefs === null) {
    harnessSignInRefsMode = "clear";
  } else if (pool.harnessSignInRefsError) {
    // Spread from a read pool whose raw column had a read error: leave the stored column byte-for-byte untouched.
    harnessSignInRefsMode = "keep";
  } else {
    nextHarnessSignInRefs = normalizeAccountPoolHarnessSignInRefs(pool.harnessSignInRefs);
    harnessSignInRefsMode = nextHarnessSignInRefs ? "set" : "clear";
  }

  // Determine three-valued intent for `allowedHarnesses` before opening the write transaction.
  let allowedHarnessesMode: "keep" | "clear" | "set";
  let nextAllowedHarnesses: PoolHarnessId[] | undefined;
  if (pool.allowedHarnesses === undefined) {
    allowedHarnessesMode = "keep";
  } else if (pool.allowedHarnesses === null) {
    allowedHarnessesMode = "clear";
  } else if (pool.allowedHarnessesError && Array.isArray(pool.allowedHarnesses) && pool.allowedHarnesses.length === 0) {
    // Spread from a read pool whose raw column failed closed (`[]` + error): leave stored column byte-for-byte untouched.
    allowedHarnessesMode = "keep";
  } else {
    nextAllowedHarnesses = normalizeAccountPoolAllowedHarnesses(pool.allowedHarnesses);
    allowedHarnessesMode = nextAllowedHarnesses ? "set" : "clear";
  }

  const now = opts?.now ?? Date.now();
  let persistedHarnessSignInRefsJson: string | null = null;
  let persistedAllowedHarnessesJson: string | null = null;

  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const existing = handle.db
      .prepare(
        `SELECT position, created_at, harness_sign_in_refs_json, allowed_harnesses_json
         FROM account_pools
         WHERE id = ?`,
      )
      .get(id) as
      | {
          position: number;
          created_at: number;
          harness_sign_in_refs_json: string | null;
          allowed_harnesses_json: string | null;
        }
      | undefined;
    const position =
      opts?.position !== undefined
        ? opts.position
        : existing
          ? existing.position
          : isDefault
            ? 0
            : (
                handle.db.prepare(`SELECT COALESCE(MAX(position), 0) AS max_pos FROM account_pools`).get() as {
                  max_pos: number;
                }
              ).max_pos + 1;
    const createdAt = existing?.created_at ?? now;
    persistedHarnessSignInRefsJson =
      harnessSignInRefsMode === "keep"
        ? (existing?.harness_sign_in_refs_json ?? null)
        : harnessSignInRefsMode === "clear"
          ? null
          : JSON.stringify(nextHarnessSignInRefs);
    persistedAllowedHarnessesJson =
      allowedHarnessesMode === "keep"
        ? (existing?.allowed_harnesses_json ?? null)
        : allowedHarnessesMode === "clear"
          ? null
          : JSON.stringify(nextAllowedHarnesses);
    handle.db
      .prepare(
        `INSERT INTO account_pools
           (id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, placement, harness_sign_in_refs_json, allowed_harnesses_json, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           is_default = excluded.is_default,
           account_order_json = excluded.account_order_json,
           disabled_kinds_json = excluded.disabled_kinds_json,
           strategy_json = excluded.strategy_json,
           placement = excluded.placement,
           harness_sign_in_refs_json = excluded.harness_sign_in_refs_json,
           allowed_harnesses_json = excluded.allowed_harnesses_json,
           position = excluded.position,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        name,
        isDefault ? 1 : 0,
        JSON.stringify(accountOrder),
        disabledKinds ? JSON.stringify(disabledKinds) : null,
        JSON.stringify(strategy),
        placement ?? null,
        persistedHarnessSignInRefsJson,
        persistedAllowedHarnessesJson,
        position,
        createdAt,
        now,
      );
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  handle.bump();
  observePoolFence();
  return rowToAccountPool({
    id,
    name,
    is_default: isDefault ? 1 : 0,
    account_order_json: JSON.stringify(accountOrder),
    disabled_kinds_json: disabledKinds ? JSON.stringify(disabledKinds) : null,
    strategy_json: JSON.stringify(strategy),
    placement: placement ?? null,
    harness_sign_in_refs_json: persistedHarnessSignInRefsJson,
    allowed_harnesses_json: persistedAllowedHarnessesJson,
  });
}

/**
 * Delete a user-created account pool and clear any `agent_pools` bindings pointing
 * to it. Refuses to delete the built-in Default Pool.
 */
export function deleteAccountPool(id: string): boolean {
  const normalizedId = normalizeAccountPoolId(id);
  if (normalizedId === DEFAULT_ACCOUNT_POOL_ID) {
    throw new Error("cannot_delete_default_account_pool");
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  let deleted = false;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const res = handle.db.prepare(`DELETE FROM account_pools WHERE id = ?`).run(normalizedId);
    deleted = Number(res.changes ?? 0) > 0;
    if (deleted) {
      handle.db.prepare(`DELETE FROM agent_pools WHERE pool_id = ?`).run(normalizedId);
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (deleted) {
    handle.bump();
    observePoolFence();
  }
  return deleted;
}

/**
 * Seed the built-in `Default Pool` additively from legacy `providerOrder` +
 * per-provider `accountOrder` when `account_pools` is empty. Leaves legacy
 * `providerOrder` and `accountOrder` untouched (Phase 1 non-breaking seam).
 */
export function seedDefaultAccountPoolFromLegacy(params?: {
  providerOrder?: readonly string[];
  accountOrderByProvider?: Readonly<Record<string, readonly string[]>>;
  allProfileIds?: readonly string[];
  resolveProvider?: (profileId: string) => string | undefined;
  now?: number;
}): { seeded: boolean; pool: AccountPool | undefined } {
  const handle = openRoutingStoreHandle();
  if (!handle || isRoutingStorePoolsLost()) {
    return { seeded: false, pool: undefined };
  }
  const existingAny = handle.db.prepare(`SELECT 1 FROM account_pools LIMIT 1`).get();
  if (existingAny) {
    return { seeded: false, pool: readAccountPool(DEFAULT_ACCOUNT_POOL_ID) };
  }
  const providerOrder = params?.providerOrder ?? readRoutingTable().providerOrder ?? [];
  const accountOrder = buildDefaultPoolAccountOrder({
    providerOrder,
    accountOrderByProvider: params?.accountOrderByProvider,
    allProfileIds: params?.allProfileIds,
    resolveProvider: params?.resolveProvider,
  });
  const now = params?.now ?? Date.now();
  const defaultPool: AccountPool = {
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder,
    strategy: { kind: "inherit" },
  };
  let seeded = false;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const stillEmpty = !handle.db.prepare(`SELECT 1 FROM account_pools LIMIT 1`).get();
    if (stillEmpty) {
      handle.db
        .prepare(
          `INSERT INTO account_pools
             (id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, position, created_at, updated_at)
           VALUES (?, ?, 1, ?, NULL, ?, 0, ?, ?)`,
        )
        .run(
          defaultPool.id,
          defaultPool.name,
          JSON.stringify(defaultPool.accountOrder),
          JSON.stringify(defaultPool.strategy),
          now,
          now,
        );
      seeded = true;
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (seeded) {
    handle.bump();
    observePoolFence();
    return { seeded: true, pool: defaultPool };
  }
  return { seeded: false, pool: readAccountPool(DEFAULT_ACCOUNT_POOL_ID) };
}

/**
 * Append newly synced profile IDs to the end of the built-in `Default Pool`
 * without ever reordering existing accounts. Seeds `Default Pool` first when
 * `account_pools` is still empty.
 */
export function appendProfilesToDefaultPool(
  profileIds: readonly string[],
  seedParams?: Parameters<typeof seedDefaultAccountPoolFromLegacy>[0],
): { changed: boolean; pool: AccountPool | undefined } {
  const handle = openRoutingStoreHandle();
  if (!handle || isRoutingStorePoolsLost()) {
    return { changed: false, pool: undefined };
  }
  const toAdd = normalizeAccountPoolOrder(profileIds);
  const existingDefault = readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
  if (!existingDefault) {
    const seeded = seedDefaultAccountPoolFromLegacy(seedParams);
    const pool = seeded.pool;
    if (!pool || toAdd.length === 0) {
      return { changed: seeded.seeded, pool };
    }
    const existingSet = new Set(pool.accountOrder);
    const missing = toAdd.filter((id) => !existingSet.has(id));
    if (missing.length === 0) {
      return { changed: seeded.seeded, pool };
    }
    const updated = writeAccountPool(
      { ...pool, accountOrder: [...pool.accountOrder, ...missing] },
      { now: seedParams?.now },
    );
    return { changed: true, pool: updated };
  }
  if (toAdd.length === 0) {
    return { changed: false, pool: existingDefault };
  }
  const existingSet = new Set(existingDefault.accountOrder);
  const missing = toAdd.filter((id) => !existingSet.has(id));
  if (missing.length === 0) {
    return { changed: false, pool: existingDefault };
  }
  const updated = writeAccountPool(
    { ...existingDefault, accountOrder: [...existingDefault.accountOrder, ...missing] },
    { now: seedParams?.now },
  );
  return { changed: true, pool: updated };
}

/**
 * Remove deleted profile IDs from every account pool's `accountOrder` atomically.
 * Returns the number of pools updated.
 */
export function removeProfilesFromAccountPools(profileIds: readonly string[], now: number = Date.now()): number {
  const removeSet = new Set(normalizeAccountPoolOrder(profileIds));
  if (removeSet.size === 0) {
    return 0;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return 0;
  }
  let updatedPools = 0;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const rows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as Array<{
      id: string;
      account_order_json: string;
    }>;
    const updateStmt = handle.db.prepare(
      `UPDATE account_pools SET account_order_json = ?, updated_at = ? WHERE id = ?`,
    );
    for (const row of rows) {
      const current = parseStoredAccountOrder(row.account_order_json);
      const next = current.filter((id) => !removeSet.has(id));
      if (next.length !== current.length) {
        updateStmt.run(JSON.stringify(next), now, row.id);
        updatedPools += 1;
      }
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (updatedPools > 0) {
    handle.bump();
    observePoolFence();
  }
  return updatedPools;
}

/**
 * Take one account out of the named pools only (D-1207 "Remove" inside a pool), atomically. Returns the pools it
 * left. Callers check first that it stays in some pool; removing it from its last pool is a disconnect.
 */
export function removeProfileFromNamedAccountPools(
  profileId: string,
  poolIds: readonly string[],
  now: number = Date.now(),
): string[] {
  const id = profileId.trim();
  const targets = new Set(poolIds.map((p) => normalizeAccountPoolId(p)));
  const handle = openRoutingStoreHandle();
  if (!handle || !id || targets.size === 0) {
    return [];
  }
  const removedFrom: string[] = [];
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const rows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as Array<{
      id: string;
      account_order_json: string;
    }>;
    const updateStmt = handle.db.prepare(
      `UPDATE account_pools SET account_order_json = ?, updated_at = ? WHERE id = ?`,
    );
    for (const row of rows) {
      if (!targets.has(row.id)) {
        continue;
      }
      const current = parseStoredAccountOrder(row.account_order_json);
      if (current.includes(id)) {
        updateStmt.run(JSON.stringify(current.filter((x) => x !== id)), now, row.id);
        removedFrom.push(row.id);
      }
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (removedFrom.length > 0) {
    handle.bump();
    observePoolFence();
  }
  return removedFrom;
}

/**
 * A reconnect that landed on a new id (`settleOAuthConnect`, outcome "replaced") gives the new id exactly the pools of
 * the row it reconnects, right after that row in each list (D-1207 review P1-1): a G1 account reconnected stays in G1
 * and never lands in Default. Any automatic placement the new id already got is undone first. Atomic.
 */
export function inheritAccountPools(fromProfileId: string, toProfileId: string, now: number = Date.now()): string[] {
  const from = fromProfileId.trim();
  const to = toProfileId.trim();
  const handle = openRoutingStoreHandle();
  if (!handle || !from || !to || from === to) {
    return [];
  }
  const joined: string[] = [];
  let changed = false;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const rows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as Array<{
      id: string;
      account_order_json: string;
    }>;
    if (!rows.some((row) => parseStoredAccountOrder(row.account_order_json).includes(from))) {
      handle.db.exec("COMMIT");
      return [];
    }
    const updateStmt = handle.db.prepare(
      `UPDATE account_pools SET account_order_json = ?, updated_at = ? WHERE id = ?`,
    );
    for (const row of rows) {
      const current = parseStoredAccountOrder(row.account_order_json);
      const without = current.filter((id) => id !== to);
      const at = without.indexOf(from);
      const next = at >= 0 ? [...without.slice(0, at + 1), to, ...without.slice(at + 1)] : without;
      if (at >= 0) {
        joined.push(row.id);
      }
      if (next.length !== current.length || next.some((id, i) => id !== current[i])) {
        updateStmt.run(JSON.stringify(next), now, row.id);
        changed = true;
      }
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (changed) {
    handle.bump();
    observePoolFence();
  }
  return joined;
}

/**
 * Rewrite migrated profile IDs across all `account_pools` rows atomically while
 * preserving exact pool priority order, and append any newly migrated profiles
 * not yet in `Default Pool` at the end.
 */
export function rewriteProfilesInAccountPools(
  mapping: Readonly<Record<string, string>>,
  opts?: { appendToDefault?: readonly string[]; now?: number },
): number {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return 0;
  }
  const map = new Map<string, string>();
  for (const [oldId, newId] of Object.entries(mapping)) {
    const o = oldId.trim();
    const n = newId.trim();
    if (o && n && o !== n) {
      map.set(o, n);
    }
  }
  const appendList = normalizeAccountPoolOrder(opts?.appendToDefault ?? []);
  if (map.size === 0 && appendList.length === 0) {
    return 0;
  }
  const now = opts?.now ?? Date.now();
  let updatedPools = 0;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const rows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as Array<{
      id: string;
      account_order_json: string;
    }>;
    const updateStmt = handle.db.prepare(
      `UPDATE account_pools SET account_order_json = ?, updated_at = ? WHERE id = ?`,
    );
    for (const row of rows) {
      const current = parseStoredAccountOrder(row.account_order_json);
      const mapped = normalizeAccountPoolOrder(current.map((id) => map.get(id) ?? id));
      const next =
        row.id === DEFAULT_ACCOUNT_POOL_ID && appendList.length > 0
          ? normalizeAccountPoolOrder([...mapped, ...appendList])
          : mapped;
      if (next.length !== current.length || next.some((id, idx) => id !== current[idx])) {
        updateStmt.run(JSON.stringify(next), now, row.id);
        updatedPools += 1;
      }
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (updatedPools > 0) {
    handle.bump();
    observePoolFence();
  }
  return updatedPools;
}

/**
 * Rewrite saved model refs inside `account_pools.strategy_json` (for pools whose
 * strategy is `{ kind: "auto", models: [...] }`) atomically in one transaction.
 */
export function rewriteStrategyModelsInAccountPools(
  rewriteChain: (models: readonly string[]) => string[] | undefined,
  now: number = Date.now(),
): number {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return 0;
  }
  let updatedPools = 0;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const rows = handle.db.prepare(`SELECT id, strategy_json FROM account_pools`).all() as Array<{
      id: string;
      strategy_json: string;
    }>;
    const updateStmt = handle.db.prepare(`UPDATE account_pools SET strategy_json = ?, updated_at = ? WHERE id = ?`);
    for (const row of rows) {
      const strategy = parseStoredStrategy(row.strategy_json);
      if (strategy.kind !== "auto" || !strategy.models || strategy.models.length === 0) {
        continue;
      }
      const nextModels = rewriteChain(strategy.models);
      if (!nextModels) {
        continue;
      }
      const nextStrategy: AccountPoolStrategy =
        nextModels.length > 0 ? { kind: "auto", models: nextModels } : { kind: "auto" };
      updateStmt.run(JSON.stringify(nextStrategy), now, row.id);
      updatedPools += 1;
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (updatedPools > 0) {
    handle.bump();
  }
  return updatedPools;
}

// ── agent_pools point-read / write / clear ──────────────────────────────────

function normalizeAgentId(agentId: string): string {
  return agentId.trim().toLowerCase();
}

export type AgentPoolReadResult =
  | { status: "present"; poolId: string }
  | { status: "absent" }
  | { status: "unavailable"; error?: string };

/**
 * Strict point-read of an agent's assigned account pool ID (`agent_pools`),
 * distinguishing absent from routing-store unavailable/read errors so active-pool
 * resolution fails closed instead of falling open to Default Pool.
 */
export function readAgentPoolStrict(agentId: string): AgentPoolReadResult {
  const key = normalizeAgentId(agentId);
  if (!key) {
    return { status: "absent" };
  }
  let handle: ReturnType<typeof openRoutingStoreHandle>;
  try {
    handle = openRoutingStoreHandle();
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
  if (!handle) {
    return { status: "unavailable" };
  }
  try {
    const row = handle.stmt(`SELECT pool_id FROM agent_pools WHERE agent_id = ?`).get(key) as
      | { pool_id: string }
      | undefined;
    const poolId = row?.pool_id?.trim();
    return poolId ? { status: "present", poolId } : { status: "absent" };
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
}

/** Point-read an agent's assigned account pool ID (`agent_pools`). */
export function readAgentPool(agentId: string): string | undefined {
  const res = readAgentPoolStrict(agentId);
  return res.status === "present" ? res.poolId : undefined;
}

/** Assign an agent's default account pool (hot-editable in `routing.db`, never touches `1p.json`). */
export function writeAgentPool(agentId: string, poolId: string, now: number = Date.now()): void {
  const key = normalizeAgentId(agentId);
  if (!key) {
    throw new Error("agent_id_required");
  }
  const normalizedPoolId = normalizeAccountPoolId(poolId);
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  handle.db
    .prepare(
      `INSERT INTO agent_pools (agent_id, pool_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET pool_id = excluded.pool_id, updated_at = excluded.updated_at`,
    )
    .run(key, normalizedPoolId, now);
  handle.bump();
  observePoolFence();
}

/** Clear an agent's explicit pool assignment so it inherits from its project or Default Pool. */
export function clearAgentPool(agentId: string): boolean {
  const key = normalizeAgentId(agentId);
  if (!key) {
    return false;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  const res = handle.db.prepare(`DELETE FROM agent_pools WHERE agent_id = ?`).run(key);
  const cleared = Number(res.changes ?? 0) > 0;
  if (cleared) {
    handle.bump();
    observePoolFence();
  }
  return cleared;
}

/** List all explicit agent -> pool bindings (bounded by agent count). */
export function listAgentPools(): Record<string, string> {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return {};
  }
  const rows = handle.stmt(`SELECT agent_id, pool_id FROM agent_pools ORDER BY agent_id ASC`).all() as Array<{
    agent_id: string;
    pool_id: string;
  }>;
  const out: Record<string, string> = {};
  for (const row of rows) {
    out[row.agent_id] = row.pool_id;
  }
  return out;
}
