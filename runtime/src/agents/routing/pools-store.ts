/**
 * Unified Account Pools (`account_pools`) and Agent Pool Bindings (`agent_pools`)
 * stored in `routing.db`.
 *
 * Phase 1 lands these tables and the built-in `Default Pool` additively while
 * keeping legacy `providerOrder` and per-provider `accountOrder` intact.
 */

import { createHash } from "node:crypto";
import {
  isPoolHarnessId,
  normalizePoolAllowedHarnessesList,
  POOL_HARNESS_IDS,
  POOL_NATIVE_HARNESS_ID,
  type PoolHarnessId,
} from "../../canon/harnesses/pool-harnesses.js";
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

/**
 * Whether the install has an account pool besides Default, even an empty one. While `routing.db` can't be trusted, the
 * saved marker answers (`pool-fence-seen.ts`).
 */
export function installHasNamedPool(): boolean {
  if (isRoutingStoreAvailable()) {
    try {
      const handle = openRoutingStoreHandle();
      if (handle) {
        return Boolean(handle.stmt("SELECT 1 FROM account_pools WHERE id != ? LIMIT 1").get(DEFAULT_ACCOUNT_POOL_ID));
      }
    } catch {
      // Unreadable: the marker answers.
    }
  }
  return isPoolFenceSeen();
}

/**
 * Accounts belonging to `poolId` for refusal wording, or `undefined` on an unpooled single-pool install.
 * Mirrors `order.ts`'s pool-fence degrade behavior: hard-fenced pools, unreadable pools, and unavailable
 * `routing.db` after a pool fence was seen fail closed with an empty set so refusal wording never names
 * another pool's account.
 */
export function readPoolAccountSetForDisplay(poolId: string | undefined): ReadonlySet<string> | undefined {
  const effectivePoolId = poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
  if (effectivePoolId === UNREADABLE_ACCOUNT_POOL_ID) {
    return new Set();
  }
  const hardFence = isHardPoolFenceId(effectivePoolId);
  let pool: AccountPool | undefined;
  try {
    pool = readAccountPool(effectivePoolId);
  } catch {
    return hardFence || isPoolFenceSeen() ? new Set() : undefined;
  }
  if (!pool) {
    if (hardFence) {
      return new Set();
    }
    if (!isRoutingStoreAvailable()) {
      return isPoolFenceSeen() ? new Set() : undefined;
    }
    return undefined;
  }
  return new Set(pool.accountOrder);
}

const POOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/;

export type AccountPoolStrategy =
  | { kind: "inherit" }
  | { kind: "profile"; profileId: string }
  | { kind: "auto"; models?: string[] };

export { isPoolHarnessId, POOL_HARNESS_IDS, POOL_NATIVE_HARNESS_ID, type PoolHarnessId };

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
 * Input shape for `writeAccountPool`:
 * - `undefined` (omitted): keep stored column byte-for-byte untouched (`NULL` on insert).
 * - `null`: clears `allowedHarnesses` to `NULL`; for `harnessSignInRefs`, stores `[]` when the pool already has a stored list or error, and leaves `NULL` when it never had one.
 * - array equal to the stored column as it reads now: keep stored column byte-for-byte untouched.
 * - any other value: validate strictly and overwrite stored column.
 * Read-only error fields (`allowedHarnessesError`, `harnessSignInRefsError`) are ignored on write.
 */
export type AccountPoolWrite = Omit<
  AccountPool,
  "harnessSignInRefs" | "allowedHarnesses" | "allowedHarnessesError" | "harnessSignInRefsError"
> & {
  harnessSignInRefs?: string[] | null;
  allowedHarnesses?: PoolHarnessId[] | null;
  /** Ignored on write; allowed here only so spreading a read `AccountPool` type-checks. */
  allowedHarnessesError?: string;
  /** Ignored on write; allowed here only so spreading a read `AccountPool` type-checks. */
  harnessSignInRefsError?: string;
};

export type AccountPoolWithRevision = {
  pool: AccountPool;
  /** Canonical content revision hash, or `null` when any stored column is unreadable or invalid. */
  revision: string | null;
};

export type AccountPoolExpected =
  | {
      kind: "revision";
      revision: string | null;
    }
  | {
      kind: "harness-sign-ins";
      harnessSignInRefs: readonly string[] | null;
      invalid?: boolean;
    }
  | {
      kind: "allowed-harnesses";
      allowedHarnesses: readonly PoolHarnessId[] | null;
      invalid?: boolean;
    };

export type AccountPoolConflictReason = "changed" | "unreadable";

export class AccountPoolConflictError extends Error {
  readonly poolId: string;
  readonly reason: AccountPoolConflictReason;
  readonly currentPool: AccountPool;
  readonly currentRevision: string | null;

  constructor(params: {
    poolId: string;
    reason: AccountPoolConflictReason;
    currentPool: AccountPool;
    currentRevision: string | null;
  }) {
    super(
      params.reason === "unreadable"
        ? `Account pool "${params.poolId}" has unreadable or invalid stored values and needs repair.`
        : `Account pool "${params.poolId}" changed since it was last read.`,
    );
    this.name = "AccountPoolConflictError";
    this.poolId = params.poolId;
    this.reason = params.reason;
    this.currentPool = params.currentPool;
    this.currentRevision = params.currentRevision;
  }
}

export class AccountPoolMissingError extends Error {
  readonly poolId: string;

  constructor(poolId: string) {
    super(`Account pool "${poolId}" does not exist.`);
    this.name = "AccountPoolMissingError";
    this.poolId = poolId;
  }
}

export function sameNullableStringList(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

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
 * Resolve what a `harnessSignInRefs: null` write stores on a pool, based on its live stored state at write time:
 * - If the pool already has a stored `harness_sign_in_refs_json` value (set — including `[]` — or unreadable),
 *   clearing it stores an explicit empty list (`[]`, "no sign-ins allowed") so removing the last sign-in or
 *   repairing a damaged list never reverts to `NULL` ("never listed") and reopens legacy fixed sign-in access.
 * - If the pool has never had a stored list (`NULL` / absent), `null` leaves it `NULL` ("never listed").
 */
export function resolveClearedHarnessSignInRefs(current: {
  rawJson?: string | null;
  refs?: readonly string[];
  error?: string;
}): string[] | null {
  const hasStoredList =
    (current.rawJson !== undefined && current.rawJson !== null) || current.refs !== undefined || Boolean(current.error);
  return hasStoredList ? [] : null;
}

/**
 * Strictly validate and deduplicate an ordered list of machine sign-in account ids at write boundaries.
 * - `undefined` or `null`: returns `undefined` (write paths resolve `null` through `resolveClearedHarnessSignInRefs` so an already-set or unreadable list becomes `[]` while a never-listed pool stays `NULL`).
 * - `[]`: explicit empty list ("no sign-ins allowed", distinct from unset).
 * - non-empty array: canonical `<provider>:<nodeId>[~<home>]` ids.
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
  return out;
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
  const normalized = normalizePoolAllowedHarnessesList(value);
  if (!normalized.ok) {
    throw new Error(`invalid_account_pool_allowed_harnesses: ${normalized.reason}`);
  }
  return normalized.harnesses;
}

const MAX_INVALID_SIGN_IN_REF_SAMPLES = 3;
const MAX_INVALID_SIGN_IN_REF_SAMPLE_LEN = 40;

function formatUnreadableSignInEntry(entry: unknown): string {
  let rendered: string;
  if (typeof entry === "string") {
    rendered = entry;
  } else {
    try {
      rendered = JSON.stringify(entry) ?? String(entry);
    } catch {
      rendered = String(entry);
    }
  }
  const singleLine = rendered
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const clipped =
    singleLine.length > MAX_INVALID_SIGN_IN_REF_SAMPLE_LEN
      ? `${singleLine.slice(0, MAX_INVALID_SIGN_IN_REF_SAMPLE_LEN - 3)}...`
      : singleLine || "(empty)";
  return JSON.stringify(clipped);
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
    return {
      refs: [],
      error: `Stored harnessSignInRefs is unreadable JSON (${formatUnreadableSignInEntry(raw)}).`,
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      refs: [],
      error: `Stored harnessSignInRefs is not a list (${formatUnreadableSignInEntry(parsed)}).`,
    };
  }
  const seen = new Set<string>();
  const refs: string[] = [];
  let invalidCount = 0;
  const invalidSamples: string[] = [];
  for (const entry of parsed) {
    // On READ validate shape only: dynamically registered machine sign-in providers may not be loaded yet,
    // and a stored ref for an unloaded provider must still read back (as unavailable) rather than blanking the list.
    const valid = parseMachineSignInRef(entry, { requireRegisteredProvider: false });
    if (!valid) {
      invalidCount += 1;
      if (invalidSamples.length < MAX_INVALID_SIGN_IN_REF_SAMPLES) {
        invalidSamples.push(formatUnreadableSignInEntry(entry));
      }
      continue;
    }
    if (!seen.has(valid.profileId)) {
      seen.add(valid.profileId);
      refs.push(valid.profileId);
    }
  }
  if (invalidCount > 0) {
    const more = invalidCount > invalidSamples.length ? `, and ${invalidCount - invalidSamples.length} more` : "";
    return {
      refs,
      error: `Stored harnessSignInRefs contains ${invalidCount} invalid reference(s): ${invalidSamples.join(", ")}${more}.`,
    };
  }
  return { refs };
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
  const normalized = normalizePoolAllowedHarnessesList(parsed);
  if (!normalized.ok) {
    return {
      allowedHarnesses: [],
      error: `Stored allowedHarnesses is invalid (${normalized.reason}); failing closed instead of treating it as all compatible.`,
    };
  }
  return { allowedHarnesses: normalized.harnesses };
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

type CanonicalAccountPoolPayload = {
  v: 1;
  id: string;
  name: string;
  accountOrder: string[];
  disabledKinds: RoutingKind[] | null;
  strategy: { kind: "inherit" } | { kind: "profile"; profileId: string } | { kind: "auto"; models: string[] | null };
  placement: PlacementStrategy | null;
  harnessSignInRefs: string[] | null;
  allowedHarnesses: PoolHarnessId[] | null;
};

/**
 * Single canonical revision hash for an account pool.
 * Includes only editable content (account order and sign-in refs as ordered lists;
 * allowed harnesses and capability switches as sorted sets). Excludes timestamps and tab position.
 */
function hashCanonicalAccountPool(canonical: CanonicalAccountPoolPayload): string {
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex").slice(0, 32);
}

function canonicalizeStrategy(strategy: AccountPoolStrategy): CanonicalAccountPoolPayload["strategy"] {
  if (strategy.kind === "profile") {
    return { kind: "profile", profileId: strategy.profileId };
  }
  if (strategy.kind === "auto") {
    return {
      kind: "auto",
      models: strategy.models && strategy.models.length > 0 ? [...strategy.models] : null,
    };
  }
  return { kind: "inherit" };
}

function strictParseAccountOrderForRevision(raw: string): { ok: true; value: string[] } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false };
  }
  for (const entry of parsed) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      return { ok: false };
    }
  }
  return { ok: true, value: normalizeAccountPoolOrder(parsed) };
}

function strictParseDisabledKindsForRevision(
  raw: string | null | undefined,
): { ok: true; value: RoutingKind[] | null } | { ok: false } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (!isRecord(parsed)) {
    return { ok: false };
  }
  const enabled: RoutingKind[] = [];
  for (const [key, flag] of Object.entries(parsed)) {
    if (!isRoutingKind(key) || typeof flag !== "boolean") {
      return { ok: false };
    }
    if (flag) {
      enabled.push(key);
    }
  }
  enabled.sort();
  return { ok: true, value: enabled.length > 0 ? enabled : null };
}

function strictParseStrategyForRevision(
  raw: string,
): { ok: true; value: CanonicalAccountPoolPayload["strategy"] } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (isRecord(parsed) && parsed.kind === "auto" && parsed.models !== undefined) {
    if (!Array.isArray(parsed.models)) {
      return { ok: false };
    }
    for (const entry of parsed.models) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        return { ok: false };
      }
    }
  }
  try {
    return { ok: true, value: canonicalizeStrategy(normalizeAccountPoolStrategy(parsed)) };
  } catch {
    return { ok: false };
  }
}

function strictParsePlacementForRevision(
  raw: string | null | undefined,
): { ok: true; value: PlacementStrategy | null } | { ok: false } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  try {
    return { ok: true, value: normalizeAccountPoolPlacement(raw) ?? null };
  } catch {
    return { ok: false };
  }
}

function strictParseHarnessSignInRefsForRevision(
  raw: string | null | undefined,
): { ok: true; value: string[] | null } | { ok: false } {
  const parsed = parseStoredHarnessSignInRefs(raw);
  if (parsed.error) {
    return { ok: false };
  }
  return { ok: true, value: parsed.refs !== undefined ? parsed.refs : null };
}

function strictParseAllowedHarnessesForRevision(
  raw: string | null | undefined,
): { ok: true; value: PoolHarnessId[] | null } | { ok: false } {
  const parsed = parseStoredAllowedHarnesses(raw);
  if (parsed.error) {
    return { ok: false };
  }
  return {
    ok: true,
    value: parsed.allowedHarnesses ? [...parsed.allowedHarnesses].toSorted() : null,
  };
}

/**
 * Compute the canonical revision directly from a stored `account_pools` row.
 * Strict parsing is used here only; `rowToAccountPool` keeps existing read and routing behavior unchanged.
 */
function computeStoredRowRevision(row: AccountPoolRow): string | null {
  let id: string;
  try {
    id = normalizeAccountPoolId(row.id);
  } catch {
    return null;
  }
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (!name) {
    return null;
  }
  const accountOrder = strictParseAccountOrderForRevision(row.account_order_json);
  if (!accountOrder.ok) {
    return null;
  }
  const disabledKinds = strictParseDisabledKindsForRevision(row.disabled_kinds_json);
  if (!disabledKinds.ok) {
    return null;
  }
  const strategy = strictParseStrategyForRevision(row.strategy_json);
  if (!strategy.ok) {
    return null;
  }
  const placement = strictParsePlacementForRevision(row.placement);
  if (!placement.ok) {
    return null;
  }
  const harnessSignInRefs = strictParseHarnessSignInRefsForRevision(row.harness_sign_in_refs_json);
  if (!harnessSignInRefs.ok) {
    return null;
  }
  const allowedHarnesses = strictParseAllowedHarnessesForRevision(row.allowed_harnesses_json);
  if (!allowedHarnesses.ok) {
    return null;
  }
  return hashCanonicalAccountPool({
    v: 1,
    id,
    name,
    accountOrder: accountOrder.value,
    disabledKinds: disabledKinds.value,
    strategy: strategy.value,
    placement: placement.value,
    harnessSignInRefs: harnessSignInRefs.value,
    allowedHarnesses: allowedHarnesses.value,
  });
}

/**
 * Compute the canonical revision for an in-memory `AccountPool` that has no stored row yet
 * (such as an unwritten synthesized Default Pool). Stored pools always read their revision
 * from the stored row via `readAccountPoolWithRevision` / `listAccountPoolsWithRevision`.
 */
export function computeAccountPoolRevision(pool: AccountPool): string | null {
  if (pool.allowedHarnessesError || pool.harnessSignInRefsError) {
    return null;
  }
  let id: string;
  try {
    id = normalizeAccountPoolId(pool.id);
  } catch {
    return null;
  }
  const name = typeof pool.name === "string" ? pool.name.trim() : "";
  if (!name) {
    return null;
  }
  const policy = resolvePoolAllowedHarnessesPolicy(pool);
  if (policy.mode === "invalid") {
    return null;
  }
  let strategy: AccountPoolStrategy;
  try {
    strategy = normalizeAccountPoolStrategy(pool.strategy);
  } catch {
    return null;
  }
  let placement: PlacementStrategy | undefined;
  try {
    placement = normalizeAccountPoolPlacement(pool.placement);
  } catch {
    return null;
  }
  const normalizedDisabled = normalizeAccountPoolDisabledKinds(pool.disabledKinds);
  const disabledKinds = normalizedDisabled ? (Object.keys(normalizedDisabled) as RoutingKind[]).toSorted() : null;
  const harnessSignInRefs = pool.harnessSignInRefs !== undefined ? [...pool.harnessSignInRefs] : null;
  const allowedHarnesses = policy.mode === "restricted" ? [...policy.harnesses].toSorted() : null;
  return hashCanonicalAccountPool({
    v: 1,
    id,
    name,
    accountOrder: normalizeAccountPoolOrder(pool.accountOrder),
    disabledKinds,
    strategy: canonicalizeStrategy(strategy),
    placement: placement ?? null,
    harnessSignInRefs,
    allowedHarnesses,
  });
}

/**
 * Single comparison owner for pool optimistic-concurrency checks (used atomically inside
 * `writeAccountPool` and reused by the approval-card path).
 * An unreadable or invalid stored value is never treated as matching a revision check.
 */
export function matchesAccountPoolExpected(
  live: { pool?: AccountPool; revision: string | null },
  expected: AccountPoolExpected,
): { ok: true } | { ok: false; reason: AccountPoolConflictReason } {
  if (expected.kind === "revision") {
    if (live.revision === null) {
      return { ok: false, reason: "unreadable" };
    }
    if (typeof expected.revision !== "string" || expected.revision !== live.revision) {
      return { ok: false, reason: "changed" };
    }
    return { ok: true };
  }
  if (expected.kind === "harness-sign-ins") {
    const liveRefs = live.pool?.harnessSignInRefs !== undefined ? live.pool.harnessSignInRefs : null;
    const expectedRefs = expected.harnessSignInRefs ?? null;
    const liveInvalid = Boolean(live.pool?.harnessSignInRefsError);
    const expectedInvalid = Boolean(expected.invalid);
    if (!sameNullableStringList(liveRefs, expectedRefs) || liveInvalid !== expectedInvalid) {
      return { ok: false, reason: liveInvalid ? "unreadable" : "changed" };
    }
    return { ok: true };
  }
  const liveInvalid = Boolean(live.pool?.allowedHarnessesError);
  const expectedInvalid = Boolean(expected.invalid);
  const liveAllowed =
    !liveInvalid && live.pool?.allowedHarnesses && live.pool.allowedHarnesses.length > 0
      ? live.pool.allowedHarnesses
      : null;
  const expectedAllowed = expected.allowedHarnesses ?? null;
  if (liveInvalid !== expectedInvalid || (!liveInvalid && !sameNullableStringList(liveAllowed, expectedAllowed))) {
    return { ok: false, reason: liveInvalid ? "unreadable" : "changed" };
  }
  return { ok: true };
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

function selectAccountPoolRows(): AccountPoolRow[] {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return [];
  }
  return handle
    .stmt(
      `SELECT id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, placement, harness_sign_in_refs_json, allowed_harnesses_json
       FROM account_pools
       ORDER BY is_default DESC, position ASC, created_at ASC, id ASC`,
    )
    .all() as AccountPoolRow[];
}

function selectAccountPoolRow(id: string): AccountPoolRow | undefined {
  const normalizedId = id.trim().toLowerCase();
  if (!normalizedId) {
    return undefined;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return undefined;
  }
  return handle
    .stmt(
      `SELECT id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, placement, harness_sign_in_refs_json, allowed_harnesses_json
       FROM account_pools
       WHERE id = ?`,
    )
    .get(normalizedId) as AccountPoolRow | undefined;
}

/** List all account pools with their canonical revisions, built-in Default Pool first. */
export function listAccountPoolsWithRevision(): AccountPoolWithRevision[] {
  return selectAccountPoolRows().map((row) => ({
    pool: rowToAccountPool(row),
    revision: computeStoredRowRevision(row),
  }));
}

/** List all account pools, built-in Default Pool first. Empty when the store is unavailable. */
export function listAccountPools(): AccountPool[] {
  return selectAccountPoolRows().map(rowToAccountPool);
}

/** A pool whose stored account list can't be read, so which accounts it holds is unknown. */
export class AccountPoolListUnreadableError extends Error {
  readonly poolName: string;
  constructor(poolId: string, poolName: string) {
    super(`stored account list of pool ${poolId} is unreadable`);
    this.name = "AccountPoolListUnreadableError";
    this.poolName = poolName;
  }
}

/** Every pool's accounts, for a change that removes some: throws where `listAccountPools` would read an empty list. */
export function listAccountPoolOrdersStrict(): Array<Pick<AccountPool, "id" | "name" | "isDefault" | "accountOrder">> {
  if (!openRoutingStoreHandle()) {
    throw new Error("routing store unavailable");
  }
  return selectAccountPoolRows().map((row) => {
    const order = strictParseAccountOrderForRevision(row.account_order_json);
    if (!order.ok) {
      throw new AccountPoolListUnreadableError(row.id, row.name.trim() || row.id);
    }
    const { id, name, isDefault } = rowToAccountPool(row);
    return { id, name, isDefault, accountOrder: order.value };
  });
}

/** Point-read one account pool by ID along with its canonical revision. Undefined when absent or store unavailable. */
export function readAccountPoolWithRevision(id: string): AccountPoolWithRevision | undefined {
  const row = selectAccountPoolRow(id);
  return row ? { pool: rowToAccountPool(row), revision: computeStoredRowRevision(row) } : undefined;
}

/** Point-read one account pool by ID. Undefined when absent or store unavailable. */
export function readAccountPool(id: string): AccountPool | undefined {
  const row = selectAccountPoolRow(id);
  return row ? rowToAccountPool(row) : undefined;
}

/** Whether a pool's stored account list can't be read. `readAccountPool` then gives the pool no accounts. */
export function isAccountPoolListUnreadable(id: string): boolean {
  try {
    const row = selectAccountPoolRow(id);
    return row !== undefined && !strictParseAccountOrderForRevision(row.account_order_json).ok;
  } catch {
    return true;
  }
}

/** Point-read the built-in Default Pool. */
export function readDefaultAccountPool(): AccountPool | undefined {
  return readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
}

function sameStringList(incoming: unknown, stored: readonly string[] | undefined): boolean {
  if (!Array.isArray(incoming) || stored === undefined) {
    return false;
  }
  return incoming.every((item): item is string => typeof item === "string") && sameNullableStringList(incoming, stored);
}

/**
 * Create or update an account pool atomically.
 * Enforces built-in default invariants: `id === "default"` is always default,
 * and non-default IDs can never claim `isDefault: true`.
 *
 * When `opts.expected` is supplied, the live pool state is checked inside the same
 * `BEGIN IMMEDIATE` transaction before any write (or Default Pool insert). Mismatches
 * roll back without writing and throw `AccountPoolConflictError`; a missing non-default
 * pool throws `AccountPoolMissingError`.
 *
 * Preservation semantics for `harnessSignInRefs` and `allowedHarnesses` (checked inside the write transaction):
 * - `undefined` (omitted): leaves the stored column byte-for-byte untouched (`NULL` on insert).
 * - `null`: clears `allowedHarnesses` to `NULL`; for `harnessSignInRefs`, stores `[]` when a stored list or error already exists, and leaves `NULL` when never listed.
 * - array equal to the stored column as it currently reads: leaves the raw stored column byte-for-byte untouched
 *   (so spreading a read `AccountPool` never rewrites or fails on unloaded providers or unreadable values),
 *   unless `opts.repair` is true and the stored column currently has a read error (explicit repair paths).
 * - any other value: validates strictly and overwrites the stored column.
 * Carried error fields (`allowedHarnessesError`, `harnessSignInRefsError`) are ignored and change nothing.
 */
export function writeAccountPool(
  pool: AccountPoolWrite,
  opts?: {
    position?: number;
    now?: number;
    expected?: AccountPoolExpected;
    repair?: boolean;
  },
): AccountPool {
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

  const now = opts?.now ?? Date.now();
  let persistedHarnessSignInRefsJson: string | null = null;
  let persistedAllowedHarnessesJson: string | null = null;

  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const existing = handle.db
      .prepare(
        `SELECT id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, placement, harness_sign_in_refs_json, allowed_harnesses_json, position, created_at
         FROM account_pools
         WHERE id = ?`,
      )
      .get(id) as (AccountPoolRow & { position: number; created_at: number }) | undefined;

    if (opts?.expected) {
      if (!existing) {
        if (!isDefault || opts.expected.kind === "revision") {
          throw new AccountPoolMissingError(id);
        }
        const check = matchesAccountPoolExpected({ pool: undefined, revision: null }, opts.expected);
        if (!check.ok) {
          throw new AccountPoolConflictError({
            poolId: id,
            reason: check.reason,
            currentPool: {
              id: DEFAULT_ACCOUNT_POOL_ID,
              name: DEFAULT_ACCOUNT_POOL_NAME,
              isDefault: true,
              accountOrder: [],
              strategy: { kind: "inherit" },
            },
            currentRevision: null,
          });
        }
      } else {
        const currentPool = rowToAccountPool(existing);
        const currentRevision = opts.expected.kind === "revision" ? computeStoredRowRevision(existing) : null;
        const check = matchesAccountPoolExpected({ pool: currentPool, revision: currentRevision }, opts.expected);
        if (!check.ok) {
          throw new AccountPoolConflictError({
            poolId: id,
            reason: check.reason,
            currentPool,
            currentRevision: opts.expected.kind === "revision" ? currentRevision : computeStoredRowRevision(existing),
          });
        }
      }
    }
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
    const existingHarnessSignInRefs =
      existing !== undefined ? parseStoredHarnessSignInRefs(existing.harness_sign_in_refs_json) : undefined;
    if (pool.harnessSignInRefs === undefined) {
      persistedHarnessSignInRefsJson = existing?.harness_sign_in_refs_json ?? null;
    } else if (pool.harnessSignInRefs === null) {
      const cleared = resolveClearedHarnessSignInRefs({
        rawJson: existing?.harness_sign_in_refs_json,
        refs: existingHarnessSignInRefs?.refs,
        error: existingHarnessSignInRefs?.error,
      });
      persistedHarnessSignInRefsJson = cleared !== null ? JSON.stringify(cleared) : null;
    } else if (
      existing !== undefined &&
      !(opts?.repair && existingHarnessSignInRefs?.error) &&
      sameStringList(pool.harnessSignInRefs, existingHarnessSignInRefs?.refs)
    ) {
      persistedHarnessSignInRefsJson = existing.harness_sign_in_refs_json ?? null;
    } else {
      const nextHarnessSignInRefs = normalizeAccountPoolHarnessSignInRefs(pool.harnessSignInRefs);
      persistedHarnessSignInRefsJson =
        nextHarnessSignInRefs !== undefined ? JSON.stringify(nextHarnessSignInRefs) : null;
    }

    const existingAllowedHarnesses =
      existing !== undefined ? parseStoredAllowedHarnesses(existing.allowed_harnesses_json) : undefined;
    if (pool.allowedHarnesses === undefined) {
      persistedAllowedHarnessesJson = existing?.allowed_harnesses_json ?? null;
    } else if (pool.allowedHarnesses === null) {
      persistedAllowedHarnessesJson = null;
    } else if (
      existing !== undefined &&
      !(opts?.repair && existingAllowedHarnesses?.error) &&
      sameStringList(pool.allowedHarnesses, existingAllowedHarnesses?.allowedHarnesses)
    ) {
      persistedAllowedHarnessesJson = existing.allowed_harnesses_json ?? null;
    } else {
      const nextAllowedHarnesses = normalizeAccountPoolAllowedHarnesses(pool.allowedHarnesses);
      persistedAllowedHarnessesJson = nextAllowedHarnesses ? JSON.stringify(nextAllowedHarnesses) : null;
    }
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
 * Delete a user-created account pool without cascading `agent_pools` bindings.
 * Callers must refuse while anything still uses the pool (`listAccountPoolUsers`).
 * Refuses to delete the built-in Default Pool.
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
