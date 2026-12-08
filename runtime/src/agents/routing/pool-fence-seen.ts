/**
 * Last-known pool-fence marker stored in `1p.db` (`player_one_meta`, key
 * `routing.poolFenceSeen`), outside `routing.db` so it survives a `routing.db`
 * failure (Arc lead ruling, 7 Dec 2026 20:21; T-1207 / T-1204).
 *
 * When `routing.db` cannot be read:
 * - On an install that has, or last had, a named pool or a non-default agent
 *   or project binding (`fenced: true`), stored accounts fail closed while
 *   keyless providers, host/env credentials, and managed infrastructure stay
 *   available through the Default Pool payer policy.
 * - On an install that only ever had Default (`fenced: false`, or no flag yet
 *   on first boot after upgrade), routing degrades to stored accounts with at
 *   most one warning every 10 minutes.
 * - If `1p.db` itself cannot be read, reads as fenced (`true`), failing closed.
 *
 * Only a readable recompute clears the flag.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { openRoutingStoreHandle } from "./store.js";

const DEFAULT_POOL_ID = "default";

export const POOL_FENCE_SEEN_META_KEY = "routing.poolFenceSeen";
export const UNREADABLE_POOL_DISPLAY_NAME = "Account pools";
export const ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL =
  "Could not read the account pools, so chats can't use your connected accounts until it's readable again. Accounts that need no sign-in still work.";
export const ROUTING_DB_POOLS_LOST_WARNING =
  "Account pools were lost because routing.db was recreated empty. Chats can't use your connected accounts until you set up your pools again. Accounts that need no sign-in still work.";
export const ROUTING_DB_DEGRADED_WARN_INTERVAL_MS = 10 * 60_000;

export type PoolFenceReason = "named-pool" | "agent-binding" | "project-binding" | "none";

export type PoolFenceSeenRecord = {
  fenced: boolean;
  at: number;
  why: PoolFenceReason;
  /**
   * True when `routing.db` was deleted and recreated empty while `fenced` was
   * true. Persisted in `1p.db` so restarts keep failing closed (no seed, no
   * placement, no clearing) until an operator pools write sets pools again.
   */
  lost?: true;
};

export type PoolFenceReadResult =
  | { status: "present"; record: PoolFenceSeenRecord }
  | { status: "absent" }
  | { status: "unreadable" };

const log = createSubsystemLogger("routing/pool-fence");

let lastDegradedWarnAt = 0;
let lastPoolsLostWarnAt = 0;
let checkedGeneration = -1;
let cachedPoolsLost = false;
let lastObservedFile: string | undefined;

function isValidReason(value: unknown): value is PoolFenceReason {
  return value === "named-pool" || value === "agent-binding" || value === "project-binding" || value === "none";
}

function parseRecord(raw: string): PoolFenceSeenRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.fenced !== "boolean") {
      return undefined;
    }
    const at = typeof rec.at === "number" && Number.isFinite(rec.at) ? rec.at : 0;
    const why: PoolFenceReason = isValidReason(rec.why) ? rec.why : rec.fenced ? "named-pool" : "none";
    const lost = rec.lost === true ? (true as const) : undefined;
    return { fenced: rec.fenced, at, why, ...(lost ? { lost } : {}) };
  } catch {
    return undefined;
  }
}

function writePoolFenceRecord(record: PoolFenceSeenRecord): PoolFenceSeenRecord | undefined {
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(POOL_FENCE_SEEN_META_KEY, JSON.stringify(record));
    return record;
  } catch {
    return undefined;
  }
}

/**
 * Log a rate-limited warning (at most once per 10 minutes) when a fenced
 * install's `routing.db` was deleted and recreated empty.
 * Returns true when a warning was emitted.
 */
export function warnRoutingDbPoolsLost(now: number = Date.now()): boolean {
  if (lastPoolsLostWarnAt !== 0 && now - lastPoolsLostWarnAt < ROUTING_DB_DEGRADED_WARN_INTERVAL_MS) {
    return false;
  }
  lastPoolsLostWarnAt = now;
  log.warn(ROUTING_DB_POOLS_LOST_WARNING);
  return true;
}

/**
 * True when `routing.db` was deleted and recreated empty while `fenced` was
 * true, and no operator pools write has set pools again yet. Latches `lost: true`
 * onto `routing.poolFenceSeen` in `1p.db` on first sight of the recreated store
 * generation so subsequent restarts stay fail-closed too.
 */
export function isRoutingStorePoolsLost(): boolean {
  let handle: ReturnType<typeof openRoutingStoreHandle>;
  try {
    handle = openRoutingStoreHandle();
  } catch {
    return false;
  }
  if (!handle) {
    return false;
  }
  if (handle.generation === checkedGeneration) {
    if (cachedPoolsLost) {
      warnRoutingDbPoolsLost();
    }
    return cachedPoolsLost;
  }
  // If this process switched to a different routing.db path (e.g. a new test temp dir
  // sharing an in-memory 1p.db), do not treat that unrelated file as a recreated copy
  // of the previous path's store.
  if (lastObservedFile !== undefined && handle.file !== undefined && lastObservedFile !== handle.file) {
    checkedGeneration = handle.generation;
    cachedPoolsLost = false;
    return false;
  }
  const record = readPoolFenceSeenRecord();
  if (record.status === "unreadable") {
    // Transient 1p.db read error: do not mark this generation checked so the next
    // call re-evaluates once 1p.db recovers. If routing.db was just recreated empty,
    // fail closed in the meantime.
    if (handle.createdEmpty === true) {
      warnRoutingDbPoolsLost();
      return true;
    }
    return false;
  }
  checkedGeneration = handle.generation;
  if (record.status === "present" && record.record.fenced && record.record.lost === true) {
    cachedPoolsLost = true;
    warnRoutingDbPoolsLost();
    return true;
  }
  if (handle.createdEmpty === true && record.status === "present" && record.record.fenced) {
    writePoolFenceRecord({ ...record.record, lost: true });
    cachedPoolsLost = true;
    warnRoutingDbPoolsLost();
    return true;
  }
  cachedPoolsLost = false;
  return false;
}

/** Whether `routing.db` can currently be opened, read, and trusted (not recreated empty while fenced). */
export function isRoutingStoreAvailable(): boolean {
  try {
    if (openRoutingStoreHandle() === null) {
      return false;
    }
    return !isRoutingStorePoolsLost();
  } catch {
    return false;
  }
}

/** Read the persisted `routing.poolFenceSeen` record from `1p.db`. */
export function readPoolFenceSeenRecord(): PoolFenceReadResult {
  try {
    const row = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(POOL_FENCE_SEEN_META_KEY) as { value?: unknown } | undefined;
    if (!row) {
      return { status: "absent" };
    }
    if (typeof row.value !== "string") {
      return { status: "unreadable" };
    }
    const record = parseRecord(row.value);
    return record ? { status: "present", record } : { status: "unreadable" };
  } catch {
    return { status: "unreadable" };
  }
}

/**
 * Whether this install is fenced when `routing.db` is unavailable.
 * An unreadable `1p.db` (or malformed marker row) reads as fenced (`true`),
 * failing closed. An absent marker (first boot before any observation) reads
 * as `false` (accepted first-boot edge).
 */
export function isPoolFenceSeen(): boolean {
  const res = readPoolFenceSeenRecord();
  if (res.status === "unreadable") {
    return true;
  }
  if (res.status === "absent") {
    return false;
  }
  return res.record.fenced;
}

function projectHasNonDefaultPoolBinding(row: {
  default_pool_id: string | null;
  allowed_pools_json: string | null;
}): boolean {
  if (typeof row.default_pool_id === "string") {
    const normalized = row.default_pool_id.trim().toLowerCase();
    if (normalized && normalized !== DEFAULT_POOL_ID) {
      return true;
    }
  }
  if (typeof row.allowed_pools_json === "string" && row.allowed_pools_json.trim()) {
    try {
      const parsed: unknown = JSON.parse(row.allowed_pools_json);
      if (!Array.isArray(parsed)) {
        return true;
      }
      for (const entry of parsed) {
        if (typeof entry !== "string") {
          continue;
        }
        const normalized = entry.trim().toLowerCase();
        if (normalized && normalized !== DEFAULT_POOL_ID) {
          return true;
        }
      }
    } catch {
      return true;
    }
  }
  return false;
}

function computeCurrentPoolFence(): { fenced: boolean; why: PoolFenceReason } | undefined {
  let handle: ReturnType<typeof openRoutingStoreHandle>;
  try {
    handle = openRoutingStoreHandle();
  } catch {
    return undefined;
  }
  if (!handle) {
    return undefined;
  }
  try {
    const namedPool = handle.stmt("SELECT 1 FROM account_pools WHERE id != ? LIMIT 1").get(DEFAULT_POOL_ID);
    if (namedPool) {
      return { fenced: true, why: "named-pool" };
    }
    const agentBinding = handle.stmt("SELECT 1 FROM agent_pools LIMIT 1").get();
    if (agentBinding) {
      return { fenced: true, why: "agent-binding" };
    }
  } catch {
    return undefined;
  }

  try {
    const rows = getPlayerOneDb()
      .prepare(
        `SELECT default_pool_id, allowed_pools_json
           FROM projects
          WHERE default_pool_id IS NOT NULL OR allowed_pools_json IS NOT NULL`,
      )
      .all() as Array<{ default_pool_id: string | null; allowed_pools_json: string | null }>;
    for (const row of rows) {
      if (projectHasNonDefaultPoolBinding(row)) {
        return { fenced: true, why: "project-binding" };
      }
    }
  } catch {
    return undefined;
  }

  return { fenced: false, why: "none" };
}

function recomputePoolFence(now: number, opts?: { allowClearLost?: boolean }): PoolFenceSeenRecord | undefined {
  if (!opts?.allowClearLost && isRoutingStorePoolsLost()) {
    const current = readPoolFenceSeenRecord();
    return current.status === "present" ? current.record : undefined;
  }
  const computed = computeCurrentPoolFence();
  if (!computed) {
    return undefined;
  }
  try {
    const handle = openRoutingStoreHandle();
    lastObservedFile = computed.fenced ? handle?.file : undefined;
  } catch {
    // Ignore; keep prior lastObservedFile.
  }
  const existing = readPoolFenceSeenRecord();
  if (
    existing.status === "present" &&
    existing.record.lost !== true &&
    existing.record.fenced === computed.fenced &&
    existing.record.why === computed.why
  ) {
    return existing.record;
  }
  const next: PoolFenceSeenRecord = {
    fenced: computed.fenced,
    at: now,
    why: computed.why,
  };
  return writePoolFenceRecord(next);
}

/**
 * Recompute `routing.poolFenceSeen` while `routing.db` and `1p.db` are readable
 * and persist it to `1p.db` (`player_one_meta`) only when the value changes.
 * Never throws; never clears the flag when either store is unreadable or when
 * `routing.db` was recreated empty while fenced.
 */
export function observePoolFence(now: number = Date.now()): PoolFenceSeenRecord | undefined {
  return recomputePoolFence(now);
}

/**
 * Called only after an operator pools write (`pools.create`, `pools.update`,
 * `pools.delete`, `pools.assignProject`, `pools.assignAgent`). Ends the
 * recreated-empty lost-pools lock and recomputes `routing.poolFenceSeen`
 * normally. Agent-tool writes must never call this.
 */
export function acknowledgeOperatorPoolsWrite(now: number = Date.now()): PoolFenceSeenRecord | undefined {
  const updated = recomputePoolFence(now, { allowClearLost: true });
  if (!updated) {
    checkedGeneration = -1;
    cachedPoolsLost = false;
    return undefined;
  }
  try {
    const handle = openRoutingStoreHandle();
    checkedGeneration = handle ? handle.generation : -1;
  } catch {
    checkedGeneration = -1;
  }
  cachedPoolsLost = false;
  return updated;
}

/**
 * Log a rate-limited warning (at most once per 10 minutes) when `routing.db` is
 * unavailable on an unfenced install and routing degrades to stored accounts.
 * Returns true when a warning was emitted.
 */
export function warnRoutingDbDegraded(now: number = Date.now()): boolean {
  if (lastDegradedWarnAt !== 0 && now - lastDegradedWarnAt < ROUTING_DB_DEGRADED_WARN_INTERVAL_MS) {
    return false;
  }
  lastDegradedWarnAt = now;
  log.warn(
    "Could not read the account pools; degrading to your connected accounts on Default Pool (no named pools or non-default bindings were last seen).",
  );
  return true;
}

/** Reset the 10-minute warning throttles and observed-generation tracker between unit tests. */
export function resetRoutingDbDegradedWarnForTests(): void {
  lastDegradedWarnAt = 0;
  lastPoolsLostWarnAt = 0;
  checkedGeneration = -1;
  cachedPoolsLost = false;
  lastObservedFile = undefined;
}
