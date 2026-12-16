/**
 * Which pools an account belongs to (D-1207, Frank, 7 Dec 2026): an account joins only the pool it is added to, and
 * the Default Pool is an ordinary pool with its own list. Nothing here treats Default as "every account".
 *
 * One reconcile does all automatic placement, so every way an account can appear (the Add dialog, chat onboarding,
 * the CLI, an agent tool, a router sync, a config entry) lands in exactly one pool:
 * - **First run (the one-time seed, behind `accountPoolMembershipSeedV1`):** only eligible accounts found in no pool
 *   join Default (Frank's (b), 22:37). An account already in a named pool stays out of Default unless its list names
 *   it. A re-run changes nothing.
 * - **Every later run:** an eligible account in no pool goes to the live add target (the pool open in the Add dialog)
 *   when it matches. Otherwise: direct accounts and single-pool router copies join Default Pool (D-1207); on a
 *   multi-pool install (>1 pool), an unclaimed router copy stays unrouted (in no pool) until placed (T-1215 / D-1214).
 *   An account already in a pool is left where it is.
 *
 * Eligible accounts are the caller's (`listPoolMemberCandidates`): the Accounts page's rows without env keys,
 * machine sign-ins (T-1214: they belong to their machine, never a pool), managed infrastructure or router connections.
 */

import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isRoutingStorePoolsLost, observePoolFence } from "./pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  listAccountPools,
  normalizeAccountPoolId,
  normalizeAccountPoolOrder,
  seedDefaultAccountPoolFromLegacy,
} from "./pools-store.js";
import { openRoutingStoreHandle } from "./store.js";

/**
 * The seed's choice, Frank's (b) (T-1207, 7 Dec 2026, 22:37): `false`, only accounts found in no pool join Default.
 * `true` would be (a), every connected account joining Default once; it's kept for tests only.
 */
export const SEED_EVERY_ACCOUNT = false;

export const POOL_MEMBERSHIP_SEED_KEY = "accountPoolMembershipSeedV1";
export const MACHINE_SIGN_IN_POOL_CLEANUP_KEY = "machineSignInPoolCleanupV1";
export const POOL_RECOVERY_HELD_OUT_KEY = "accountPoolRecoveryHeldOut";
export const ACCOUNT_ADD_TARGET_KEY = "accountAddTarget";
export const VANISHED_ROUTER_COPY_POOLS_KEY = "vanishedRouterCopyPools";
/** How long a pool chosen in the Add dialog waits for its sign-in before an account goes to Default instead. */
export const ACCOUNT_ADD_TARGET_TTL_MS = 15 * 60_000;

export type PoolMemberCandidate = {
  id: string;
  /** The account's provider (normalized for auth), matched against the add target's. */
  provider?: string;
  /** A router's copy of an upstream account. */
  routerCopy?: boolean;
  /** Adapter id (e.g. `"cliproxy"`) for a router copy, matched against router add targets. */
  routerAdapter?: string;
  /** Parent router connection provider id (e.g. `"cliproxy"` or named router id), matched against router add targets. */
  routerConnectionProvider?: string;
  /** The platform's own (a Player One plan account): never placed by the add target. */
  platformOwned?: boolean;
};

export type PoolMembershipMarker = {
  version: 1;
  seededAt: number;
  seedMode: "every-account" | "no-pool-only";
  seedAdded: number;
};

export type MachineSignInPoolCleanupMarker = {
  version: 1;
  cleanedAt: number;
  removedCount: number;
};

export type MachineSignInPoolCleanupResult = {
  cleaned: boolean;
  removed: Array<{ id: string; poolId: string }>;
};

/**
 * `providerId`: the provider whose connect set it; only an account of that provider takes it (review P2-3).
 * `excludeIds`: accounts already sitting unpooled when the target was set, so a pre-existing unrouted router copy
 * cannot steal a later Add-dialog target from the new account being added (T-1215).
 */
export type AccountAddTarget = { poolId: string; expiresAt: number; providerId?: string; excludeIds?: string[] };

export type PoolMembershipReconcileResult = {
  seeded: boolean;
  placed: Array<{ id: string; poolId: string }>;
};

type PoolRow = { id: string; account_order_json: string };

/** Error code when a disconnect targets an account still in one or more pools without matching `confirmPoolIds`. */
export const POOL_DISCONNECT_CONFIRM_CODE = "pool_disconnect_confirm";

export type AccountPoolRef = { id: string; name: string };

/**
 * Add-dialog card ids (and legacy aliases) whose id differs from the provider their account is stored under (T-1208).
 * Canonicalised here in addition to the UI so stale or direct RPC targets still match the stored account's provider.
 */
const CARD_ID_TO_STORED_PROVIDER: Readonly<Record<string, string>> = {
  "claude-code": "anthropic",
  "anthropic-api": "anthropic",
  "anthropic-oauth": "anthropic",
  "anthropic-api-key": "anthropic",
  codex: "openai-codex",
  "openai-api": "openai",
  "openai-api-key": "openai",
  "google-api": "google",
  "google-api-key": "google",
  "xai-api": "xai",
  "xai-oauth": "xai",
  "xai-api-key": "xai",
  "github-copilot-token": "github-copilot",
};

/** Canonical stored provider id for an add-target provider or Add-dialog card id. */
export function normalizeAddTargetProviderId(providerId: string): string {
  const trimmed = providerId.trim().toLowerCase();
  return normalizeProviderIdForAuth(CARD_ID_TO_STORED_PROVIDER[trimmed] ?? trimmed);
}

/** Live pools in `routing.db` that currently contain any of `profileIds`, in pool order. */
export function poolsContainingProfiles(profileIds: readonly string[]): AccountPoolRef[] {
  const targets = new Set(profileIds.map((id) => id.trim()).filter(Boolean));
  if (targets.size === 0) {
    return [];
  }
  const matched: AccountPoolRef[] = [];
  for (const pool of listAccountPools()) {
    if (pool.accountOrder.some((id) => targets.has(id))) {
      matched.push({ id: pool.id, name: pool.name });
    }
  }
  return matched;
}

/**
 * True when `confirmPoolIds` names the exact set of live pools in `livePools` (order-insensitive).
 * An account in no pool needs no confirm. Missing, extra, or stale pool ids fail closed.
 */
export function matchesConfirmedPools(livePools: readonly AccountPoolRef[], confirmPoolIds: unknown): boolean {
  if (livePools.length === 0) {
    return true;
  }
  if (!Array.isArray(confirmPoolIds)) {
    return false;
  }
  const confirmed = new Set<string>();
  for (const raw of confirmPoolIds) {
    if (typeof raw !== "string" || !raw.trim()) {
      return false;
    }
    try {
      confirmed.add(normalizeAccountPoolId(raw));
    } catch {
      return false;
    }
  }
  return confirmed.size === livePools.length && livePools.every((pool) => confirmed.has(pool.id));
}

/** Structured refusal payload for `pool_disconnect_confirm`, listing every live pool the disconnect leaves. */
export function poolDisconnectConfirmError(pools: readonly AccountPoolRef[]): {
  code: string;
  message: string;
  details: { pools: AccountPoolRef[] };
} {
  const list = pools.map((p) => ({ id: p.id, name: p.name }));
  const names = list.map((p) => p.name).join(", ");
  const ids = JSON.stringify(list.map((p) => p.id));
  const message =
    list.length === 1
      ? `This account is in ${names}. Confirm disconnecting it from ${names} (send confirmPoolIds: ${ids}).`
      : `This account is in ${names}. Confirm disconnecting it from all of them (send confirmPoolIds: ${ids}).`;
  return {
    code: POOL_DISCONNECT_CONFIRM_CODE,
    message,
    details: { pools: list },
  };
}

const sameProvider = (a: string, b: string) => normalizeAddTargetProviderId(a) === normalizeAddTargetProviderId(b);

function candidateMatchesAddTarget(
  candidate: PoolMemberCandidate,
  target: AccountAddTarget | undefined,
): { matches: boolean; routerConnectionMatch: boolean } {
  if (!target || candidate.platformOwned) {
    return { matches: false, routerConnectionMatch: false };
  }
  if (target.excludeIds?.includes(candidate.id)) {
    return { matches: false, routerConnectionMatch: false };
  }
  if (candidate.routerCopy) {
    // Router copies take an Add target ONLY when the target explicitly names the router (its adapter or parent
    // connection provider, e.g. `cliproxy`). Never let a router copy consume an upstream-provider target
    // (`anthropic`, `openai-codex`) or an untargeted custom-endpoint target set by a direct sign-in — otherwise
    // a concurrent router sync steals the target and dumps the direct account into Default Pool (T-1215).
    const routerMatch = Boolean(
      target.providerId &&
      ((candidate.routerAdapter && sameProvider(target.providerId, candidate.routerAdapter)) ||
        (candidate.routerConnectionProvider && sameProvider(target.providerId, candidate.routerConnectionProvider))),
    );
    return { matches: routerMatch, routerConnectionMatch: routerMatch };
  }
  if (!target.providerId) {
    return { matches: true, routerConnectionMatch: false };
  }
  if (!candidate.provider || sameProvider(target.providerId, candidate.provider)) {
    return { matches: true, routerConnectionMatch: false };
  }
  return { matches: false, routerConnectionMatch: false };
}

function parseOrder(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? normalizeAccountPoolOrder(parsed) : [];
  } catch {
    return [];
  }
}

function readSetting(key: string): unknown {
  const handle = openRoutingStoreHandle();
  const row = handle?.stmt(`SELECT value_json FROM routing_settings WHERE key = ?`).get(key) as
    | { value_json: string }
    | undefined;
  if (!row?.value_json) {
    return undefined;
  }
  try {
    return JSON.parse(row.value_json) as unknown;
  } catch {
    return undefined;
  }
}

function parseMarker(value: unknown): PoolMembershipMarker | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (rec.version !== 1) {
    return undefined;
  }
  return {
    version: 1,
    seededAt: typeof rec.seededAt === "number" ? rec.seededAt : 0,
    seedMode: rec.seedMode === "no-pool-only" ? "no-pool-only" : "every-account",
    seedAdded: typeof rec.seedAdded === "number" ? rec.seedAdded : 0,
  };
}

function parseAddTarget(value: unknown): AccountAddTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const poolId = typeof rec.poolId === "string" ? rec.poolId.trim().toLowerCase() : "";
  const expiresAt = typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt) ? rec.expiresAt : 0;
  const providerId = typeof rec.providerId === "string" && rec.providerId.trim() ? rec.providerId.trim() : undefined;
  const excludeIds = Array.isArray(rec.excludeIds) ? normalizeAccountPoolOrder(rec.excludeIds) : [];
  return poolId
    ? {
        poolId,
        expiresAt,
        ...(providerId ? { providerId } : {}),
        ...(excludeIds.length > 0 ? { excludeIds } : {}),
      }
    : undefined;
}

function parseHeldOut(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return normalizeAccountPoolOrder(value);
}

function parseMachineCleanupMarker(value: unknown): MachineSignInPoolCleanupMarker | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (rec.version !== 1) {
    return undefined;
  }
  return {
    version: 1,
    cleanedAt: typeof rec.cleanedAt === "number" ? rec.cleanedAt : 0,
    removedCount: typeof rec.removedCount === "number" ? rec.removedCount : 0,
  };
}

/** The one-time seed's record, or undefined before it has run. */
export function readPoolMembershipMarker(): PoolMembershipMarker | undefined {
  return parseMarker(readSetting(POOL_MEMBERSHIP_SEED_KEY));
}

/** Record of the one-time clean-up that took machine sign-ins out of account pools, or undefined before it has run. */
export function readMachineSignInPoolCleanupMarker(): MachineSignInPoolCleanupMarker | undefined {
  return parseMachineCleanupMarker(readSetting(MACHINE_SIGN_IN_POOL_CLEANUP_KEY));
}

/**
 * One-time idempotent clean-up (T-1214): remove stored `type: "machine"` sign-in profile IDs from every account pool
 * and from `accountPoolRecoveryHeldOut` without disconnecting any account. Runs once behind
 * `machineSignInPoolCleanupV1`; later calls take no write lock.
 */
export function cleanupMachineSignInsFromPoolsOnce(params: {
  machineProfileIds: readonly string[];
  now?: number;
}): MachineSignInPoolCleanupResult {
  const handle = openRoutingStoreHandle();
  if (!handle || isRoutingStorePoolsLost()) {
    return { cleaned: false, removed: [] };
  }
  if (readMachineSignInPoolCleanupMarker()) {
    return { cleaned: false, removed: [] };
  }
  const now = params.now ?? Date.now();
  const machineSet = new Set(normalizeAccountPoolOrder(params.machineProfileIds));
  const removed: Array<{ id: string; poolId: string }> = [];
  let poolsChanged = false;
  let ran = false;

  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const markerRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(MACHINE_SIGN_IN_POOL_CLEANUP_KEY) as { value_json: string } | undefined;
    let existingMarker: MachineSignInPoolCleanupMarker | undefined;
    try {
      existingMarker = markerRow ? parseMachineCleanupMarker(JSON.parse(markerRow.value_json)) : undefined;
    } catch {
      existingMarker = undefined;
    }
    if (existingMarker) {
      handle.db.exec("COMMIT");
      return { cleaned: false, removed: [] };
    }

    if (machineSet.size > 0) {
      const rows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as PoolRow[];
      const updatePool = handle.db.prepare(
        `UPDATE account_pools SET account_order_json = ?, updated_at = ? WHERE id = ?`,
      );
      for (const row of rows) {
        const current = parseOrder(row.account_order_json);
        const next: string[] = [];
        for (const id of current) {
          if (machineSet.has(id)) {
            removed.push({ id, poolId: row.id });
          } else {
            next.push(id);
          }
        }
        if (next.length !== current.length) {
          updatePool.run(JSON.stringify(next), now, row.id);
          poolsChanged = true;
        }
      }

      const heldOutRow = handle.db
        .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
        .get(POOL_RECOVERY_HELD_OUT_KEY) as { value_json: string } | undefined;
      if (heldOutRow?.value_json) {
        let heldOutList: string[] = [];
        try {
          heldOutList = parseHeldOut(JSON.parse(heldOutRow.value_json));
        } catch {
          heldOutList = [];
        }
        const remaining = heldOutList.filter((id) => !machineSet.has(id));
        if (remaining.length !== heldOutList.length) {
          if (remaining.length === 0) {
            handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(POOL_RECOVERY_HELD_OUT_KEY);
          } else {
            handle.db
              .prepare(
                `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
              )
              .run(POOL_RECOVERY_HELD_OUT_KEY, JSON.stringify(remaining));
          }
        }
      }
    }

    const nextMarker: MachineSignInPoolCleanupMarker = {
      version: 1,
      cleanedAt: now,
      removedCount: removed.length,
    };
    handle.db
      .prepare(
        `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(MACHINE_SIGN_IN_POOL_CLEANUP_KEY, JSON.stringify(nextMarker));
    ran = true;
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }

  if (ran) {
    handle.bump();
  }
  if (poolsChanged) {
    observePoolFence(now);
  }
  return { cleaned: ran, removed };
}

/**
 * Accounts that were already connected when `routing.db` was recovered after
 * being deleted and recreated empty, and were not yet placed into any pool.
 * They stay held out of automatic placement (and therefore unroutable) until
 * the operator explicitly places them in a pool.
 */
export function readPoolRecoveryHeldOut(): string[] {
  return parseHeldOut(readSetting(POOL_RECOVERY_HELD_OUT_KEY));
}

/**
 * Record recovery after a deleted/recreated-empty `routing.db` loss:
 * - Writes `accountPoolMembershipSeedV1` (if absent) so the one-time seed does
 *   not re-run and dump pre-existing accounts into Default Pool.
 * - Persists every currently unpooled account from `existingAccountIds` into
 *   `accountPoolRecoveryHeldOut` so automatic placement skips them until the
 *   operator places them explicitly. Newly connected accounts added after
 *   recovery are not in this set and get placed normally.
 */
export function markPoolsRecoveredAfterLoss(existingAccountIds: readonly string[], now: number = Date.now()): string[] {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return [];
  }
  const normalizedExisting = normalizeAccountPoolOrder(existingAccountIds);
  let heldOut: string[] = [];
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const markerRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(POOL_MEMBERSHIP_SEED_KEY) as { value_json: string } | undefined;
    let marker: PoolMembershipMarker | undefined;
    try {
      marker = markerRow ? parseMarker(JSON.parse(markerRow.value_json)) : undefined;
    } catch {
      marker = undefined;
    }
    if (!marker) {
      const nextMarker: PoolMembershipMarker = {
        version: 1,
        seededAt: now,
        seedMode: "no-pool-only",
        seedAdded: 0,
      };
      handle.db
        .prepare(
          `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(POOL_MEMBERSHIP_SEED_KEY, JSON.stringify(nextMarker));
    }

    const pooled = new Set<string>();
    const rows = handle.db.prepare(`SELECT account_order_json FROM account_pools`).all() as Array<{
      account_order_json: string;
    }>;
    for (const row of rows) {
      for (const id of parseOrder(row.account_order_json)) {
        pooled.add(id);
      }
    }

    const prevRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(POOL_RECOVERY_HELD_OUT_KEY) as { value_json: string } | undefined;
    let prevHeldOut: string[] = [];
    try {
      prevHeldOut = prevRow ? parseHeldOut(JSON.parse(prevRow.value_json)) : [];
    } catch {
      prevHeldOut = [];
    }

    heldOut = normalizeAccountPoolOrder([...prevHeldOut, ...normalizedExisting]).filter((id) => !pooled.has(id));
    if (heldOut.length === 0) {
      handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(POOL_RECOVERY_HELD_OUT_KEY);
    } else {
      handle.db
        .prepare(
          `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(POOL_RECOVERY_HELD_OUT_KEY, JSON.stringify(heldOut));
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  handle.bump();
  return heldOut;
}

/**
 * Remove any accounts from `accountPoolRecoveryHeldOut` that the operator has
 * since placed into a pool. No-op when nothing is held out.
 */
export function prunePoolRecoveryHeldOut(): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return;
  }
  const current = readPoolRecoveryHeldOut();
  if (current.length === 0) {
    return;
  }
  const pooled = new Set<string>();
  const rows = handle.stmt(`SELECT account_order_json FROM account_pools`).all() as Array<{
    account_order_json: string;
  }>;
  for (const row of rows) {
    for (const id of parseOrder(row.account_order_json)) {
      pooled.add(id);
    }
  }
  const remaining = current.filter((id) => !pooled.has(id));
  if (remaining.length === current.length) {
    return;
  }
  if (remaining.length === 0) {
    handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(POOL_RECOVERY_HELD_OUT_KEY);
  } else {
    handle.db
      .prepare(
        `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(POOL_RECOVERY_HELD_OUT_KEY, JSON.stringify(remaining));
  }
  handle.bump();
}

/** The pool the next new account goes to, while it is live. */
export function readAccountAddTarget(now: number = Date.now()): AccountAddTarget | undefined {
  const target = parseAddTarget(readSetting(ACCOUNT_ADD_TARGET_KEY));
  return target && target.expiresAt > now ? target : undefined;
}

/**
 * Set (or with `null`, clear) the pool the next new account joins: the pool open when a connect starts in the Add
 * dialog. It is not cleared when the dialog closes, since a sign-in can finish after that; the first account placed
 * consumes it, and it expires after `ACCOUNT_ADD_TARGET_TTL_MS`.
 */
export function writeAccountAddTarget(
  poolId: string | null,
  now: number = Date.now(),
  providerId?: string,
  options?: { excludeIds?: readonly string[] },
): AccountAddTarget | undefined {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  if (poolId === null) {
    handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(ACCOUNT_ADD_TARGET_KEY);
    handle.bump();
    return undefined;
  }
  const id = normalizeAccountPoolId(poolId);
  const exists = handle.db.prepare(`SELECT 1 FROM account_pools WHERE id = ?`).get(id);
  if (!exists && id !== DEFAULT_ACCOUNT_POOL_ID) {
    throw new Error("account_pool_not_found");
  }
  const provider = providerId?.trim() ? normalizeAddTargetProviderId(providerId) : undefined;
  const excludeIds = options?.excludeIds ? normalizeAccountPoolOrder(options.excludeIds) : [];
  const target: AccountAddTarget = {
    poolId: id,
    expiresAt: now + ACCOUNT_ADD_TARGET_TTL_MS,
    ...(provider ? { providerId: provider } : {}),
    ...(excludeIds.length > 0 ? { excludeIds } : {}),
  };
  handle.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(ACCOUNT_ADD_TARGET_KEY, JSON.stringify(target));
  handle.bump();
  return target;
}

/** Clear the add target when it names `poolId` (the pool was deleted). */
export function clearAccountAddTargetForPool(poolId: string): void {
  const handle = openRoutingStoreHandle();
  const target = parseAddTarget(readSetting(ACCOUNT_ADD_TARGET_KEY));
  if (handle && target && target.poolId === normalizeAccountPoolId(poolId)) {
    handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(ACCOUNT_ADD_TARGET_KEY);
    handle.bump();
  }
}

export type VanishedRouterCopyRef = {
  profileId: string;
  connectionProfileId: string;
  ref: string;
  /** Canonical upstream provider id (e.g. `"anthropic"`, `"openai-codex"`). */
  provider?: string;
  /** Stable vendor account id (e.g. Codex `chatgpt_account_id`), when known. */
  accountId?: string;
  /** Upstream sign-in email, when known. */
  email?: string;
};

export type VanishedRouterCopyIdentity = {
  connectionProfileId: string;
  ref?: string;
  provider?: string;
  accountId?: string;
  email?: string;
};

export type VanishedRouterCopyPoolRecord = {
  pools: Array<{ poolId: string; index: number }>;
  harnessPools: Array<{
    harness: string;
    accountEntry?: Record<string, unknown>;
    accountIndex?: number;
    inOut?: boolean;
  }>;
  savedAt: number;
  /** Sibling identity fields so restoring via any tier removes its sibling keys cleanly. */
  identity?: VanishedRouterCopyIdentity;
  /** True when two distinct vanished copies collided on this key with incompatible pools (fail closed). */
  ambiguous?: true;
};

const HARNESS_POOL_KEY_PREFIX = "harnessPool:";
const VANISHED_ACCOUNT_KEY_PREFIX = "acct\u0000";
const VANISHED_EMAIL_KEY_PREFIX = "email\u0000";

function normalizeVanishedProvider(provider: string | undefined): string | undefined {
  const trimmed = provider?.trim();
  if (!trimmed) {
    return undefined;
  }
  const normalized = normalizeProviderIdForAuth(trimmed);
  return normalized || undefined;
}

function normalizeVanishedToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed || undefined;
}

function vanishedRouterCopyKey(connectionProfileId: string, ref: string): string {
  return `${connectionProfileId.trim()}\u0000${ref.trim()}`;
}

function vanishedRouterCopyAccountKey(connectionProfileId: string, provider: string, accountId: string): string {
  return `${VANISHED_ACCOUNT_KEY_PREFIX}${connectionProfileId.trim()}\u0000${provider}\u0000${accountId}`;
}

export function vanishedRouterCopyEmailScopeKey(connectionProfileId: string, provider: string, email: string): string {
  const conn = connectionProfileId.trim();
  const prov = normalizeVanishedProvider(provider) ?? "";
  const normEmail = normalizeVanishedToken(email) ?? "";
  return `${conn}\u0000${prov}\u0000${normEmail}`;
}

function vanishedRouterCopyEmailKey(connectionProfileId: string, provider: string, email: string): string {
  return `${VANISHED_EMAIL_KEY_PREFIX}${vanishedRouterCopyEmailScopeKey(connectionProfileId, provider, email)}`;
}

function samePoolIdSet(
  a: ReadonlyArray<{ poolId: string; index: number }>,
  b: ReadonlyArray<{ poolId: string; index: number }>,
): boolean {
  const setA = new Set(a.map((p) => p.poolId));
  const setB = new Set(b.map((p) => p.poolId));
  return setA.size === setB.size && [...setA].every((id) => setB.has(id));
}

function parseVanishedIdentity(raw: unknown): VanishedRouterCopyIdentity | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const connectionProfileId = typeof rec.connectionProfileId === "string" ? rec.connectionProfileId.trim() : "";
  if (!connectionProfileId) {
    return undefined;
  }
  const ref = typeof rec.ref === "string" && rec.ref.trim() ? rec.ref.trim() : undefined;
  const provider = typeof rec.provider === "string" ? normalizeVanishedProvider(rec.provider) : undefined;
  const accountId = typeof rec.accountId === "string" ? normalizeVanishedToken(rec.accountId) : undefined;
  const email = typeof rec.email === "string" ? normalizeVanishedToken(rec.email) : undefined;
  return {
    connectionProfileId,
    ...(ref ? { ref } : {}),
    ...(provider ? { provider } : {}),
    ...(accountId ? { accountId } : {}),
    ...(email ? { email } : {}),
  };
}

function parseVanishedRouterCopyMap(raw: unknown): Record<string, VanishedRouterCopyPoolRecord> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, VanishedRouterCopyPoolRecord> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const rec = value as {
      pools?: unknown;
      harnessPools?: unknown;
      savedAt?: unknown;
      identity?: unknown;
      ambiguous?: unknown;
    };
    const pools: Array<{ poolId: string; index: number }> = [];
    if (Array.isArray(rec.pools)) {
      for (const item of rec.pools) {
        const entry = item as { poolId?: unknown; index?: unknown } | null;
        if (typeof entry?.poolId === "string" && entry.poolId.trim()) {
          const index =
            typeof entry.index === "number" && Number.isFinite(entry.index) ? Math.max(0, Math.floor(entry.index)) : 0;
          pools.push({ poolId: entry.poolId.trim().toLowerCase(), index });
        }
      }
    }
    const harnessPools: VanishedRouterCopyPoolRecord["harnessPools"] = [];
    if (Array.isArray(rec.harnessPools)) {
      for (const item of rec.harnessPools) {
        const entry = item as {
          harness?: unknown;
          accountEntry?: unknown;
          accountIndex?: unknown;
          inOut?: unknown;
        } | null;
        if (typeof entry?.harness !== "string" || !entry.harness.trim()) {
          continue;
        }
        const accountEntry =
          entry.accountEntry && typeof entry.accountEntry === "object" && !Array.isArray(entry.accountEntry)
            ? { ...(entry.accountEntry as Record<string, unknown>) }
            : undefined;
        const accountIndex =
          typeof entry.accountIndex === "number" && Number.isFinite(entry.accountIndex)
            ? Math.max(0, Math.floor(entry.accountIndex))
            : undefined;
        harnessPools.push({
          harness: entry.harness.trim(),
          ...(accountEntry ? { accountEntry } : {}),
          ...(accountIndex !== undefined ? { accountIndex } : {}),
          ...(entry.inOut === true ? { inOut: true } : {}),
        });
      }
    }
    const identity = parseVanishedIdentity(rec.identity);
    const ambiguous = rec.ambiguous === true ? (true as const) : undefined;
    if (pools.length > 0 || harnessPools.length > 0 || ambiguous) {
      out[key] = {
        pools,
        harnessPools,
        savedAt: typeof rec.savedAt === "number" && Number.isFinite(rec.savedAt) ? rec.savedAt : 0,
        ...(identity ? { identity } : {}),
        ...(ambiguous ? { ambiguous } : {}),
      };
    }
  }
  return out;
}

/**
 * Snapshot pool positions and `harnessPool:*` entries for router copies that vanished in a sync pass, keyed by:
 * 1. `connectionProfileId + via.ref` (exact handle, backwards-compatible),
 * 2. `connectionProfileId + provider + accountId` (stable vendor workspace id, e.g. Codex `chatgpt_account_id`), and
 * 3. `connectionProfileId + provider + email` (stable OAuth email across fresh re-sign-ins, T-1215).
 *
 * When two distinct copies collide on the same `(connectionProfileId, provider, email)` with incompatible pools, the
 * email key is marked `ambiguous: true` so restore fails closed rather than guessing a payer.
 */
export function rememberVanishedRouterCopyPools(
  entries: readonly VanishedRouterCopyRef[],
  now: number = Date.now(),
): number {
  const valid = entries.filter((e) => e.profileId.trim() && e.connectionProfileId.trim() && e.ref.trim());
  if (valid.length === 0) {
    return 0;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return 0;
  }
  let savedCount = 0;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const poolRows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as PoolRow[];
    const orders = poolRows.map((row) => ({ id: row.id, order: parseOrder(row.account_order_json) }));
    const harnessRows = handle.db
      .prepare(`SELECT key, value_json FROM routing_settings WHERE key LIKE 'harnessPool:%'`)
      .all() as Array<{ key: string; value_json: string }>;
    const parsedHarnesses: Array<{ harness: string; accounts: unknown[]; out: string[] }> = [];
    for (const row of harnessRows) {
      const harness = row.key.slice(HARNESS_POOL_KEY_PREFIX.length);
      if (!harness) {
        continue;
      }
      try {
        const parsed = JSON.parse(row.value_json) as { accounts?: unknown; out?: unknown } | null;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          continue;
        }
        parsedHarnesses.push({
          harness,
          accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
          out: Array.isArray(parsed.out) ? parsed.out.filter((id): id is string => typeof id === "string") : [],
        });
      } catch {
        // Ignore malformed harnessPool rows.
      }
    }

    const existingRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(VANISHED_ROUTER_COPY_POOLS_KEY) as { value_json: string } | undefined;
    let map: Record<string, VanishedRouterCopyPoolRecord> = {};
    if (existingRow?.value_json) {
      try {
        map = parseVanishedRouterCopyMap(JSON.parse(existingRow.value_json));
      } catch {
        map = {};
      }
    }

    for (const entry of valid) {
      const profileId = entry.profileId.trim();
      const connectionProfileId = entry.connectionProfileId.trim();
      const ref = entry.ref.trim();
      const provider = normalizeVanishedProvider(entry.provider);
      const accountId = normalizeVanishedToken(entry.accountId);
      const email = normalizeVanishedToken(entry.email);
      const pools: Array<{ poolId: string; index: number }> = [];
      for (const pool of orders) {
        const idx = pool.order.indexOf(profileId);
        if (idx >= 0) {
          pools.push({ poolId: pool.id, index: idx });
        }
      }
      const harnessPools: VanishedRouterCopyPoolRecord["harnessPools"] = [];
      for (const hp of parsedHarnesses) {
        const accountIndex = hp.accounts.findIndex(
          (item) => (item as { profileId?: unknown } | null)?.profileId === profileId,
        );
        const inOut = hp.out.includes(profileId);
        if (accountIndex >= 0 || inOut) {
          const accountEntry =
            accountIndex >= 0 && hp.accounts[accountIndex] && typeof hp.accounts[accountIndex] === "object"
              ? { ...(hp.accounts[accountIndex] as Record<string, unknown>) }
              : undefined;
          harnessPools.push({
            harness: hp.harness,
            ...(accountEntry ? { accountEntry, accountIndex } : {}),
            ...(inOut ? { inOut: true } : {}),
          });
        }
      }
      if (pools.length > 0 || harnessPools.length > 0) {
        const identity: VanishedRouterCopyIdentity = {
          connectionProfileId,
          ref,
          ...(provider ? { provider } : {}),
          ...(accountId ? { accountId } : {}),
          ...(email ? { email } : {}),
        };
        const record: VanishedRouterCopyPoolRecord = {
          pools,
          harnessPools,
          savedAt: now,
          identity,
        };
        map[vanishedRouterCopyKey(connectionProfileId, ref)] = record;
        if (provider && accountId) {
          map[vanishedRouterCopyAccountKey(connectionProfileId, provider, accountId)] = record;
        }
        if (provider && email) {
          const emailKey = vanishedRouterCopyEmailKey(connectionProfileId, provider, email);
          const existingEmailRec = map[emailKey];
          const sameIdentity =
            existingEmailRec?.identity?.ref === ref ||
            (Boolean(accountId) && existingEmailRec?.identity?.accountId === accountId);
          const distinctIncompatible =
            Boolean(existingEmailRec) &&
            !sameIdentity &&
            (existingEmailRec.ambiguous === true ||
              (Boolean(accountId) &&
                Boolean(existingEmailRec.identity?.accountId) &&
                existingEmailRec.identity?.accountId !== accountId) ||
              !samePoolIdSet(existingEmailRec.pools, pools));
          if (distinctIncompatible) {
            map[emailKey] = {
              pools: [],
              harnessPools: [],
              savedAt: now,
              ambiguous: true,
              identity: { connectionProfileId, provider, email },
            };
          } else {
            map[emailKey] = record;
          }
        }
        savedCount += 1;
      }
    }

    if (savedCount > 0) {
      handle.db
        .prepare(
          `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(VANISHED_ROUTER_COPY_POOLS_KEY, JSON.stringify(map));
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (savedCount > 0) {
    handle.bump();
  }
  return savedCount;
}

function deleteVanishedSiblingKeys(
  map: Record<string, VanishedRouterCopyPoolRecord>,
  matchedKey: string,
  record: VanishedRouterCopyPoolRecord,
): void {
  delete map[matchedKey];
  const id = record.identity;
  if (!id) {
    return;
  }
  if (id.ref) {
    const refKey = vanishedRouterCopyKey(id.connectionProfileId, id.ref);
    if (refKey !== matchedKey) {
      delete map[refKey];
    }
  }
  if (id.provider && id.accountId) {
    const acctKey = vanishedRouterCopyAccountKey(id.connectionProfileId, id.provider, id.accountId);
    if (acctKey !== matchedKey) {
      delete map[acctKey];
    }
  }
  if (id.provider && id.email) {
    const emailKey = vanishedRouterCopyEmailKey(id.connectionProfileId, id.provider, id.email);
    const existingEmail = map[emailKey];
    // Never clear an `ambiguous` marker or another sibling's email entry.
    if (
      emailKey !== matchedKey &&
      existingEmail &&
      !existingEmail.ambiguous &&
      (!id.ref || !existingEmail.identity?.ref || existingEmail.identity.ref === id.ref)
    ) {
      delete map[emailKey];
    }
  }
}

/**
 * Restore saved pools and `harnessPool:*` entries for returning router copies, checking in order:
 * 1. exact `connectionProfileId + via.ref`,
 * 2. stable `connectionProfileId + provider + accountId` (e.g. Codex `chatgpt_account_id`),
 * 3. stable `connectionProfileId + provider + email` (fails closed when ambiguous across live/returning/vanished copies).
 *
 * Returns the set of `profileId`s placed into at least one surviving saved pool so callers skip new-account placement.
 */
export function restoreVanishedRouterCopyPools(
  entries: readonly VanishedRouterCopyRef[],
  now: number = Date.now(),
  options?: {
    /** Counts of already-live accounts per `vanishedRouterCopyEmailScopeKey(conn, provider, email)` for ambiguity checks. */
    liveEmailCounts?: ReadonlyMap<string, number>;
  },
): Set<string> {
  const restored = new Set<string>();
  const valid = entries.filter((e) => e.profileId.trim() && e.connectionProfileId.trim() && e.ref.trim());
  if (valid.length === 0) {
    return restored;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return restored;
  }
  // Count email occurrences across returning copies + already-live copies on the same (connection, provider).
  const totalEmailCounts = new Map<string, number>(options?.liveEmailCounts ?? []);
  for (const entry of valid) {
    const provider = normalizeVanishedProvider(entry.provider);
    const email = normalizeVanishedToken(entry.email);
    if (provider && email) {
      const scope = vanishedRouterCopyEmailScopeKey(entry.connectionProfileId, provider, email);
      totalEmailCounts.set(scope, (totalEmailCounts.get(scope) ?? 0) + 1);
    }
  }

  let changed = false;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const existingRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(VANISHED_ROUTER_COPY_POOLS_KEY) as { value_json: string } | undefined;
    let map: Record<string, VanishedRouterCopyPoolRecord> = {};
    if (existingRow?.value_json) {
      try {
        map = parseVanishedRouterCopyMap(JSON.parse(existingRow.value_json));
      } catch {
        map = {};
      }
    }
    if (Object.keys(map).length === 0) {
      handle.db.exec("COMMIT");
      return restored;
    }

    const poolRows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as PoolRow[];
    const orders = new Map(poolRows.map((r) => [r.id, parseOrder(r.account_order_json)]));
    const touchedPools = new Set<string>();
    let mapChanged = false;

    for (const entry of valid) {
      const profileId = entry.profileId.trim();
      const connectionProfileId = entry.connectionProfileId.trim();
      const ref = entry.ref.trim();
      const provider = normalizeVanishedProvider(entry.provider);
      const accountId = normalizeVanishedToken(entry.accountId);
      const email = normalizeVanishedToken(entry.email);

      let matchedKey: string | undefined;
      let record: VanishedRouterCopyPoolRecord | undefined;

      // Tier 1: exact router handle (via.ref).
      const refKey = vanishedRouterCopyKey(connectionProfileId, ref);
      if (map[refKey] && !map[refKey].ambiguous) {
        matchedKey = refKey;
        record = map[refKey];
      }

      // Tier 2: stable vendor account id (e.g. Codex chatgpt_account_id).
      if (!record && provider && accountId) {
        const acctKey = vanishedRouterCopyAccountKey(connectionProfileId, provider, accountId);
        if (map[acctKey] && !map[acctKey].ambiguous) {
          matchedKey = acctKey;
          record = map[acctKey];
        }
      }

      // Tier 3: stable normalized sign-in email (fail closed on ambiguity or conflicting accountId).
      if (!record && provider && email) {
        const emailKey = vanishedRouterCopyEmailKey(connectionProfileId, provider, email);
        const candidate = map[emailKey];
        const scope = vanishedRouterCopyEmailScopeKey(connectionProfileId, provider, email);
        const emailCount = totalEmailCounts.get(scope) ?? 1;
        const accountIdMismatch = Boolean(
          accountId && candidate?.identity?.accountId && candidate.identity.accountId !== accountId,
        );
        if (candidate && !candidate.ambiguous && !accountIdMismatch && emailCount <= 1) {
          matchedKey = emailKey;
          record = candidate;
        }
      }

      if (!record || !matchedKey) {
        continue;
      }
      deleteVanishedSiblingKeys(map, matchedKey, record);
      mapChanged = true;

      const savedPoolIds = new Set(record.pools.map((p) => p.poolId));
      let placedInSavedPool = false;
      for (const saved of record.pools) {
        const order = orders.get(saved.poolId);
        if (!order) {
          continue;
        }
        if (!order.includes(profileId)) {
          const insertAt = Math.min(Math.max(0, saved.index), order.length);
          order.splice(insertAt, 0, profileId);
          touchedPools.add(saved.poolId);
        }
        placedInSavedPool = true;
      }

      // If the 250ms reconcile beat us and appended the returning copy to Default, undo that when Default was not one
      // of its saved pools.
      if (placedInSavedPool && !savedPoolIds.has(DEFAULT_ACCOUNT_POOL_ID)) {
        const defaultOrder = orders.get(DEFAULT_ACCOUNT_POOL_ID);
        if (defaultOrder) {
          const idx = defaultOrder.indexOf(profileId);
          if (idx >= 0) {
            defaultOrder.splice(idx, 1);
            touchedPools.add(DEFAULT_ACCOUNT_POOL_ID);
          }
        }
      }

      if (placedInSavedPool) {
        restored.add(profileId);
      }

      for (const hp of record.harnessPools) {
        const settingKey = `${HARNESS_POOL_KEY_PREFIX}${hp.harness}`;
        const row = handle.db.prepare(`SELECT value_json FROM routing_settings WHERE key = ?`).get(settingKey) as
          | { value_json: string }
          | undefined;
        if (!row?.value_json) {
          continue;
        }
        try {
          const parsed = JSON.parse(row.value_json) as Record<string, unknown> | null;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            continue;
          }
          let hpChanged = false;
          if (hp.accountEntry && Array.isArray(parsed.accounts)) {
            const accounts = [...parsed.accounts];
            const alreadyPresent = accounts.some(
              (item) => (item as { profileId?: unknown } | null)?.profileId === profileId,
            );
            if (!alreadyPresent) {
              const insertAt = Math.min(Math.max(0, hp.accountIndex ?? accounts.length), accounts.length);
              accounts.splice(insertAt, 0, { ...hp.accountEntry, profileId });
              parsed.accounts = accounts;
              hpChanged = true;
            }
          }
          if (hp.inOut && Array.isArray(parsed.out)) {
            const out = [...parsed.out];
            if (!out.includes(profileId)) {
              out.push(profileId);
              parsed.out = out;
              hpChanged = true;
            }
          }
          if (hpChanged) {
            handle.db
              .prepare(
                `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
              )
              .run(settingKey, JSON.stringify(parsed));
            changed = true;
          }
        } catch {
          // Ignore malformed harnessPool rows.
        }
      }
    }

    const updatePool = handle.db.prepare(
      `UPDATE account_pools SET account_order_json = ?, updated_at = ? WHERE id = ?`,
    );
    for (const poolId of touchedPools) {
      updatePool.run(JSON.stringify(orders.get(poolId) ?? []), now, poolId);
      changed = true;
    }
    if (mapChanged) {
      if (Object.keys(map).length === 0) {
        handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(VANISHED_ROUTER_COPY_POOLS_KEY);
      } else {
        handle.db
          .prepare(
            `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
          )
          .run(VANISHED_ROUTER_COPY_POOLS_KEY, JSON.stringify(map));
      }
      changed = true;
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (changed) {
    handle.bump();
    observePoolFence(now);
  }
  return restored;
}

/** Drop saved vanished-copy pool records (all identity tiers) for a disconnected router connection. */
export function clearVanishedRouterCopyPoolsForConnection(connectionProfileId: string): void {
  const conn = connectionProfileId.trim();
  if (!conn) {
    return;
  }
  const refPrefix = `${conn}\u0000`;
  const acctPrefix = `${VANISHED_ACCOUNT_KEY_PREFIX}${conn}\u0000`;
  const emailPrefix = `${VANISHED_EMAIL_KEY_PREFIX}${conn}\u0000`;
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return;
  }
  let changed = false;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const existingRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(VANISHED_ROUTER_COPY_POOLS_KEY) as { value_json: string } | undefined;
    if (existingRow?.value_json) {
      const map = parseVanishedRouterCopyMap(JSON.parse(existingRow.value_json));
      for (const key of Object.keys(map)) {
        if (key.startsWith(refPrefix) || key.startsWith(acctPrefix) || key.startsWith(emailPrefix)) {
          delete map[key];
          changed = true;
        }
      }
      if (changed) {
        if (Object.keys(map).length === 0) {
          handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(VANISHED_ROUTER_COPY_POOLS_KEY);
        } else {
          handle.db
            .prepare(
              `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
               ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
            )
            .run(VANISHED_ROUTER_COPY_POOLS_KEY, JSON.stringify(map));
        }
      }
    }
    handle.db.exec("COMMIT");
  } catch {
    handle.db.exec("ROLLBACK");
  }
  if (changed) {
    handle.bump();
  }
}

export type SyncedRouterCopyPlacementResult = {
  placed: Array<{ id: string; poolId: string }>;
  unrouted: string[];
};

/**
 * Place newly synced router copies (already ordered for Default Pool, and not restored by vanished-copy restore):
 * - If a live `accountAddTarget` explicitly names this router (adapter or parent connection provider, e.g. `cliproxy`),
 *   place into `target.poolId` and consume the target across the batch. Direct-account upstream targets (`anthropic`,
 *   `openai-codex`) and untargeted targets are never consumed by router copies.
 * - Else on a single-pool install (`account_pools` has <= 1 pool), append to Default Pool (D-1207).
 * - Else on a multi-pool install (`account_pools` has > 1 pool), leave unrouted in no pool until placed (T-1215).
 */
export function placeNewlySyncedRouterCopies(params: {
  candidates: readonly PoolMemberCandidate[];
  seedParams?: Parameters<typeof seedDefaultAccountPoolFromLegacy>[0];
  now?: number;
}): SyncedRouterCopyPlacementResult {
  const candidates: PoolMemberCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of params.candidates) {
    const id = raw.id.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      candidates.push({ ...raw, id, routerCopy: true });
    }
  }
  if (candidates.length === 0) {
    return { placed: [], unrouted: [] };
  }
  const handle = openRoutingStoreHandle();
  if (!handle || isRoutingStorePoolsLost()) {
    return { placed: [], unrouted: candidates.map((c) => c.id) };
  }
  const now = params.now ?? Date.now();
  // Seed Default Pool from legacy order only when `account_pools` is still completely empty (fresh single-pool install).
  if (listAccountPools().length === 0) {
    seedDefaultAccountPoolFromLegacy(params.seedParams);
  }
  const placed: Array<{ id: string; poolId: string }> = [];
  const unrouted: string[] = [];
  let changed = false;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const rows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as PoolRow[];
    const orders = new Map(rows.map((r) => [r.id, parseOrder(r.account_order_json)]));
    if (!orders.has(DEFAULT_ACCOUNT_POOL_ID)) {
      handle.db
        .prepare(
          `INSERT INTO account_pools
             (id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, position, created_at, updated_at)
           VALUES (?, ?, 1, '[]', NULL, '{"kind":"inherit"}', 0, ?, ?)`,
        )
        .run(DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, now, now);
      orders.set(DEFAULT_ACCOUNT_POOL_ID, []);
      changed = true;
    }
    const isMultiPool = orders.size > 1;
    const touched = new Set<string>();
    const inAnyPool = (id: string) => [...orders.values()].some((order) => order.includes(id));
    const append = (poolId: string, id: string) => {
      const order = orders.get(poolId);
      if (order && !order.includes(id)) {
        order.push(id);
        touched.add(poolId);
        placed.push({ id, poolId });
      }
    };

    const heldOutRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(POOL_RECOVERY_HELD_OUT_KEY) as { value_json: string } | undefined;
    let heldOutList: string[] = [];
    try {
      heldOutList = heldOutRow ? parseHeldOut(JSON.parse(heldOutRow.value_json)) : [];
    } catch {
      heldOutList = [];
    }
    const heldOut = new Set(heldOutList);

    const targetRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(ACCOUNT_ADD_TARGET_KEY) as { value_json: string } | undefined;
    let target: AccountAddTarget | undefined;
    try {
      target = targetRow ? parseAddTarget(JSON.parse(targetRow.value_json)) : undefined;
    } catch {
      target = undefined;
    }
    let targetLive = Boolean(target && target.expiresAt > now && orders.has(target.poolId));
    let consumeTargetAfterPass = false;

    for (const c of candidates) {
      if (inAnyPool(c.id)) {
        continue;
      }
      if (heldOut.has(c.id)) {
        unrouted.push(c.id);
        continue;
      }
      const targetMatch = targetLive
        ? candidateMatchesAddTarget(c, target)
        : { matches: false, routerConnectionMatch: false };
      if (targetMatch.matches && target) {
        append(target.poolId, c.id);
        if (targetMatch.routerConnectionMatch) {
          consumeTargetAfterPass = true;
        } else {
          handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(ACCOUNT_ADD_TARGET_KEY);
          targetLive = false;
          changed = true;
        }
      } else if (!isMultiPool) {
        append(DEFAULT_ACCOUNT_POOL_ID, c.id);
      } else {
        unrouted.push(c.id);
      }
    }

    if (consumeTargetAfterPass) {
      handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(ACCOUNT_ADD_TARGET_KEY);
      changed = true;
    }

    const update = handle.db.prepare(`UPDATE account_pools SET account_order_json = ?, updated_at = ? WHERE id = ?`);
    for (const poolId of touched) {
      update.run(JSON.stringify(orders.get(poolId) ?? []), now, poolId);
      changed = true;
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (changed) {
    handle.bump();
    observePoolFence(now);
  }
  return { placed, unrouted };
}

/**
 * Place accounts into pools as the header says, in one transaction. Idempotent: a run with the same candidates after
 * a finished run changes nothing.
 */
export function reconcilePoolMembership(params: {
  candidates: readonly PoolMemberCandidate[];
  now?: number;
  /** Tests only: the seed choice; production reads `SEED_EVERY_ACCOUNT`. */
  seedEveryAccount?: boolean;
}): PoolMembershipReconcileResult {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return { seeded: false, placed: [] };
  }
  if (isRoutingStorePoolsLost()) {
    return { seeded: false, placed: [] };
  }
  const now = params.now ?? Date.now();
  const seedEveryAccount = params.seedEveryAccount ?? SEED_EVERY_ACCOUNT;
  const candidates = new Map<string, PoolMemberCandidate>();
  for (const c of params.candidates) {
    const id = c.id.trim();
    if (id && !candidates.has(id)) {
      candidates.set(id, { ...c, id });
    }
  }
  // Read-only first: after the seed, a run where no unpooled account would be placed takes no write lock.
  if (readPoolMembershipMarker()) {
    const poolRows = handle.stmt(`SELECT id, account_order_json FROM account_pools`).all() as PoolRow[];
    const poolIds = new Set(poolRows.map((row) => row.id));
    const pooled = new Set<string>();
    for (const row of poolRows) {
      for (const id of parseOrder(row.account_order_json)) {
        pooled.add(id);
      }
    }
    const heldOut = new Set(readPoolRecoveryHeldOut());
    const heldOutStale = [...heldOut].some((id) => pooled.has(id));
    const hasDefault = poolIds.has(DEFAULT_ACCOUNT_POOL_ID);
    const isMultiPool = poolRows.length > 1;
    const rawTarget = readAccountAddTarget(now);
    const liveTarget = rawTarget && poolIds.has(rawTarget.poolId) ? rawTarget : undefined;
    const nothingToPlace = [...candidates.values()].every((c) => {
      if (pooled.has(c.id) || heldOut.has(c.id)) {
        return true;
      }
      // On multi-pool installs, unclaimed router copies stay unrouted without taking a write lock.
      return Boolean(c.routerCopy && isMultiPool && !candidateMatchesAddTarget(c, liveTarget).matches);
    });
    if (hasDefault && !heldOutStale && nothingToPlace) {
      observePoolFence(now);
      return { seeded: false, placed: [] };
    }
  }
  const placed: Array<{ id: string; poolId: string }> = [];
  let seeded = false;
  let changed = false;
  handle.db.exec("BEGIN IMMEDIATE");
  try {
    const rows = handle.db.prepare(`SELECT id, account_order_json FROM account_pools`).all() as PoolRow[];
    const orders = new Map(rows.map((r) => [r.id, parseOrder(r.account_order_json)]));
    if (!orders.has(DEFAULT_ACCOUNT_POOL_ID)) {
      handle.db
        .prepare(
          `INSERT INTO account_pools
             (id, name, is_default, account_order_json, disabled_kinds_json, strategy_json, position, created_at, updated_at)
           VALUES (?, ?, 1, '[]', NULL, '{"kind":"inherit"}', 0, ?, ?)`,
        )
        .run(DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, now, now);
      orders.set(DEFAULT_ACCOUNT_POOL_ID, []);
      changed = true;
    }
    const touched = new Set<string>();
    const inAnyPool = (id: string) => [...orders.values()].some((order) => order.includes(id));
    const append = (poolId: string, id: string) => {
      const order = orders.get(poolId);
      if (order && !order.includes(id)) {
        order.push(id);
        touched.add(poolId);
        placed.push({ id, poolId });
      }
    };

    const markerRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(POOL_MEMBERSHIP_SEED_KEY) as { value_json: string } | undefined;
    let marker: PoolMembershipMarker | undefined;
    try {
      marker = markerRow ? parseMarker(JSON.parse(markerRow.value_json)) : undefined;
    } catch {
      marker = undefined;
    }

    const heldOutRow = handle.db
      .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(POOL_RECOVERY_HELD_OUT_KEY) as { value_json: string } | undefined;
    let heldOutList: string[] = [];
    try {
      heldOutList = heldOutRow ? parseHeldOut(JSON.parse(heldOutRow.value_json)) : [];
    } catch {
      heldOutList = [];
    }
    const heldOut = new Set(heldOutList);

    if (!marker) {
      // The one-time seed.
      const defaultOrder = orders.get(DEFAULT_ACCOUNT_POOL_ID) ?? [];
      for (const id of candidates.keys()) {
        if (heldOut.has(id)) {
          continue;
        }
        if (seedEveryAccount ? !defaultOrder.includes(id) : !inAnyPool(id)) {
          append(DEFAULT_ACCOUNT_POOL_ID, id);
        }
      }
      seeded = true;
    } else {
      const isMultiPool = orders.size > 1;
      const targetRow = handle.db
        .prepare(`SELECT value_json FROM routing_settings WHERE key = ?`)
        .get(ACCOUNT_ADD_TARGET_KEY) as { value_json: string } | undefined;
      let target: AccountAddTarget | undefined;
      try {
        target = targetRow ? parseAddTarget(JSON.parse(targetRow.value_json)) : undefined;
      } catch {
        target = undefined;
      }
      let targetLive = Boolean(target && target.expiresAt > now && orders.has(target.poolId));
      let consumeTargetAfterPass = false;
      for (const c of candidates.values()) {
        if (inAnyPool(c.id) || heldOut.has(c.id)) {
          continue;
        }
        const targetMatch = targetLive
          ? candidateMatchesAddTarget(c, target)
          : { matches: false, routerConnectionMatch: false };
        if (targetMatch.matches && target) {
          append(target.poolId, c.id);
          if (targetMatch.routerConnectionMatch) {
            consumeTargetAfterPass = true;
          } else {
            // One account per add: the first placement consumes the target.
            handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(ACCOUNT_ADD_TARGET_KEY);
            targetLive = false;
            changed = true;
          }
        } else if (c.routerCopy && isMultiPool) {
          // Multi-pool install (T-1215): unclaimed router copies stay unrouted until placed.
          continue;
        } else {
          append(DEFAULT_ACCOUNT_POOL_ID, c.id);
        }
      }
      if (consumeTargetAfterPass) {
        handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(ACCOUNT_ADD_TARGET_KEY);
        changed = true;
      }
    }

    if (heldOut.size > 0) {
      const remaining = heldOutList.filter((id) => !inAnyPool(id));
      if (remaining.length !== heldOutList.length) {
        if (remaining.length === 0) {
          handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(POOL_RECOVERY_HELD_OUT_KEY);
        } else {
          handle.db
            .prepare(
              `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
               ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
            )
            .run(POOL_RECOVERY_HELD_OUT_KEY, JSON.stringify(remaining));
        }
        changed = true;
      }
    }

    const update = handle.db.prepare(`UPDATE account_pools SET account_order_json = ?, updated_at = ? WHERE id = ?`);
    for (const poolId of touched) {
      update.run(JSON.stringify(orders.get(poolId) ?? []), now, poolId);
      changed = true;
    }
    if (!marker) {
      const nextMarker: PoolMembershipMarker = {
        version: 1,
        seededAt: now,
        seedMode: seedEveryAccount ? "every-account" : "no-pool-only",
        seedAdded: placed.length,
      };
      handle.db
        .prepare(
          `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        )
        .run(POOL_MEMBERSHIP_SEED_KEY, JSON.stringify(nextMarker));
      changed = true;
    }
    handle.db.exec("COMMIT");
  } catch (err) {
    handle.db.exec("ROLLBACK");
    throw err;
  }
  if (changed) {
    handle.bump();
  }
  observePoolFence(now);
  return { seeded, placed };
}
