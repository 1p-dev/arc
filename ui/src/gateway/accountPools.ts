import { useCallback, useEffect, useRef, useState } from "react";
import {
  readPoolInUseRefusal,
  type PoolDeleteRefusal,
  type PoolDeleteRefusalUser,
  type PoolDeleteRefusalUserKind,
} from "@/lib/pool-delete-refusal";
import { isRoutingKind, type RoutingKind } from "@/lib/provider-kinds";
import type { GatewayClient } from "./client";
import { useGateway, useGatewayStatus } from "./hooks";
import { subscribeModelCatalogRevision } from "./modelCatalogRevision";

export {
  readPoolInUseRefusal,
  type PoolDeleteRefusal,
  type PoolDeleteRefusalUser,
  type PoolDeleteRefusalUserKind,
};

/**
 * Unified Account Pools gateway client (`pools.*`).
 *
 * Consumes the P3-1 wire contract with graceful degradation when talking to a
 * runtime or test double that has not registered `pools.*` yet: reads fall back
 * to a single synthetic Default Pool and report `supported: false` so callers
 * can still render the flat account list and fall back on legacy ordering writes.
 */

export const DEFAULT_POOL_ID = "default";
export const DEFAULT_POOL_NAME = "Default Pool";

export const ACCOUNT_POOL_PLACEMENTS = ["spread", "fill", "reserve", "soonest-refill"] as const;
export type AccountPoolPlacement = (typeof ACCOUNT_POOL_PLACEMENTS)[number];

export {
  isPoolHarnessId,
  POOL_HARNESS_IDS,
  POOL_NATIVE_HARNESS_ID,
  type PoolHarnessId,
} from "@/lib/pool-harness-ids";

/** Fail-closed worked-out allowed-harnesses policy returned by `pools.list`. */
export type PoolAllowedHarnessesPolicy =
  | { mode: "all-compatible" }
  | { mode: "restricted"; harnesses: string[] }
  | { mode: "invalid"; reason: string };

export type PoolHarnessSignInStatus = "signed-in" | "needs-verifying" | "expired" | "unavailable";

export type PoolHarnessSignInRefView = {
  profileId: string;
  provider: string;
  nodeId: string;
  home?: string;
  status: PoolHarnessSignInStatus;
  available: boolean;
};

export type AccountPoolStrategy =
  | { kind: "inherit" }
  | { kind: "profile"; profileId: string }
  | { kind: "auto"; models?: string[] };

export type AccountPool = {
  id: string;
  name: string;
  isDefault: boolean;
  /**
   * Canonical content revision hash for optimistic concurrency on `pools.update`.
   * `null` means stored values were unreadable and the pool needs repair before saving;
   * `undefined` when talking to an older runtime without revisions.
   */
  revision?: string | null;
  accountOrder: string[];
  disabledKinds?: Partial<Record<RoutingKind, true>>;
  strategy: AccountPoolStrategy;
  /** Optional per-pool account placement strategy; undefined inherits install-wide placement. */
  placement?: AccountPoolPlacement;
  /** Worked-out allowed-harnesses policy from `pools.list`; absent on older runtimes. Never read `allowedHarnesses` for display. */
  allowedHarnessesPolicy?: PoolAllowedHarnessesPolicy;
  /** Present when stored `allowedHarnesses` on this pool were unreadable or invalid. */
  allowedHarnessesError?: string;
  /** Resolved machine sign-in references held by this pool (`pools.list` only). */
  harnessSignIns?: PoolHarnessSignInRefView[];
  /** The sign-in list was set and is empty, so it lets none in; absent when the pool never had a list. */
  harnessSignInsEmptied?: true;
  /** Present when stored harness sign-in references on this pool were unreadable or invalid. */
  harnessSignInRefsError?: string;
  readyCount?: number;
  accountCount: number;
  /** Number of live non-seat model API keys currently bound to this pool. */
  apiKeyCount?: number;
  /**
   * Who pays for this pool, in the runtime's own words (`describePoolPayer`): the one line the agent's `assign_pool`
   * card shows too, so the operator's dialog and the agent's card read the same. Absent from an older runtime.
   */
  payerSummary?: string;
};

export type AccountPoolsListResult = {
  pools: AccountPool[];
  defaultPoolId: string;
  /** Each agent's own default pool, by agent id (`agent_pools`); an agent with none is not in the map. */
  agentPools: Record<string, string>;
  /** Eligible accounts currently in no pool (e.g. newly synced router accounts on multi-pool installs). */
  unpooledProfileIds: string[];
  /** The runtime can't open its pool store: the list is Default Pool alone, and a pool missing from it isn't known to be deleted. */
  storeUnavailable?: boolean;
  /** The pools were lost with their store and none was written since. Any write of pools ends that for the whole install. */
  poolsLost?: boolean;
  supported: boolean;
};

export type CreateAccountPoolInput = {
  name?: string;
  accountOrder?: string[];
  disabledKinds?: Partial<Record<RoutingKind, true>>;
  strategy?: AccountPoolStrategy;
  placement?: AccountPoolPlacement | null;
  /** Machine sign-in references (`undefined` omitted, `null` cleared). */
  harnessSignInRefs?: string[] | null;
  /** Permitted harness ids (`undefined` omitted, `null` cleared to all compatible). */
  allowedHarnesses?: string[] | null;
};

export type UpdateAccountPoolInput = {
  id: string;
  name?: string;
  accountOrder?: string[];
  disabledKinds?: Partial<Record<RoutingKind, true>> | null;
  strategy?: AccountPoolStrategy;
  placement?: AccountPoolPlacement | null;
  /** Machine sign-in references (`undefined` untouched, `null` cleared). */
  harnessSignInRefs?: string[] | null;
  /** Permitted harness ids (`undefined` untouched, `null` cleared to all compatible). */
  allowedHarnesses?: string[] | null;
  /** Revision hash read from the pool row; omitted only when no revision is present. Never send `null`. */
  expectedRevision?: string;
};

export type AssignProjectAccountPoolsInput = {
  projectId: string;
  defaultPoolId?: string | null;
  allowedPools?: string[] | null;
};

export type AssignAgentAccountPoolInput = {
  agentId: string;
  /** `null` clears the agent's own pool, so its chats follow the project's, then the Default Pool. */
  poolId: string | null;
};

export function createFallbackDefaultPool(accountOrder: readonly string[] = []): AccountPool {
  return {
    id: DEFAULT_POOL_ID,
    name: DEFAULT_POOL_NAME,
    isDefault: true,
    accountOrder: [...accountOrder],
    strategy: { kind: "inherit" },
    accountCount: accountOrder.length,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAccountPoolStrategy(raw: unknown): AccountPoolStrategy {
  if (!isRecord(raw) || typeof raw.kind !== "string") {
    return { kind: "inherit" };
  }
  if (raw.kind === "profile" && typeof raw.profileId === "string" && raw.profileId.trim()) {
    return { kind: "profile", profileId: raw.profileId.trim() };
  }
  if (raw.kind === "auto") {
    const models = Array.isArray(raw.models)
      ? raw.models.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined;
    return models && models.length > 0 ? { kind: "auto", models } : { kind: "auto" };
  }
  return { kind: "inherit" };
}

export function parseDisabledKinds(raw: unknown): Partial<Record<RoutingKind, true>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Partial<Record<RoutingKind, true>> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (value === true && isRoutingKind(key)) {
      out[key] = true;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function parseAccountPoolPlacement(raw: unknown): AccountPoolPlacement | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return (ACCOUNT_POOL_PLACEMENTS as readonly string[]).includes(normalized)
    ? (normalized as AccountPoolPlacement)
    : undefined;
}

const POOL_SIGN_IN_STATUSES: ReadonlySet<PoolHarnessSignInStatus> = new Set([
  "signed-in",
  "needs-verifying",
  "expired",
  "unavailable",
]);

export function parsePoolAllowedHarnessesPolicy(raw: unknown): PoolAllowedHarnessesPolicy | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || typeof raw.mode !== "string") {
    return { mode: "invalid", reason: "Stored allowed harnesses policy is malformed." };
  }
  if (raw.mode === "all-compatible") {
    return { mode: "all-compatible" };
  }
  if (raw.mode === "restricted") {
    if (!Array.isArray(raw.harnesses) || raw.harnesses.length === 0) {
      return { mode: "invalid", reason: "Stored allowed harnesses list is invalid." };
    }
    const seen = new Set<string>();
    const harnesses: string[] = [];
    for (const entry of raw.harnesses) {
      if (typeof entry !== "string" || !entry.trim()) {
        return { mode: "invalid", reason: "Stored allowed harnesses list contains an invalid entry." };
      }
      const normalized = entry.trim().toLowerCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        harnesses.push(normalized);
      }
    }
    return { mode: "restricted", harnesses };
  }
  if (raw.mode === "invalid") {
    const reason =
      typeof raw.reason === "string" && raw.reason.trim()
        ? raw.reason.trim()
        : "Stored allowed harnesses value could not be read.";
    return { mode: "invalid", reason };
  }
  return { mode: "invalid", reason: `Unrecognised allowed harnesses policy (${raw.mode}).` };
}

export function parsePoolHarnessSignIns(raw: unknown): PoolHarnessSignInRefView[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PoolHarnessSignInRefView[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const profileId = typeof item.profileId === "string" ? item.profileId.trim() : "";
    if (!profileId || seen.has(profileId)) continue;
    seen.add(profileId);
    const provider = typeof item.provider === "string" ? item.provider.trim() : "";
    const nodeId = typeof item.nodeId === "string" ? item.nodeId.trim() : "";
    const home = typeof item.home === "string" && item.home.trim() ? item.home.trim() : undefined;
    const status: PoolHarnessSignInStatus =
      typeof item.status === "string" && POOL_SIGN_IN_STATUSES.has(item.status as PoolHarnessSignInStatus)
        ? (item.status as PoolHarnessSignInStatus)
        : "unavailable";
    const available = item.available === true;
    out.push({
      profileId,
      provider,
      nodeId,
      ...(home ? { home } : {}),
      status,
      available,
    });
  }
  return out;
}

export function parseAccountPool(raw: unknown): AccountPool | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const isDefault = raw.isDefault === true || id === DEFAULT_POOL_ID;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : isDefault ? DEFAULT_POOL_NAME : id;
  const revision: string | null | undefined =
    raw.revision === null
      ? null
      : typeof raw.revision === "string" && raw.revision.trim()
        ? raw.revision.trim()
        : undefined;
  const accountOrder = Array.isArray(raw.accountOrder)
    ? raw.accountOrder.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
  const disabledKinds = parseDisabledKinds(raw.disabledKinds);
  const strategy = parseAccountPoolStrategy(raw.strategy);
  const placement = parseAccountPoolPlacement(raw.placement);
  const allowedHarnessesPolicy = parsePoolAllowedHarnessesPolicy(raw.allowedHarnessesPolicy);
  const allowedHarnessesError =
    typeof raw.allowedHarnessesError === "string" && raw.allowedHarnessesError.trim()
      ? raw.allowedHarnessesError.trim()
      : undefined;
  const harnessSignIns = parsePoolHarnessSignIns(raw.harnessSignIns);
  const harnessSignInRefsError =
    typeof raw.harnessSignInRefsError === "string" && raw.harnessSignInRefsError.trim()
      ? raw.harnessSignInRefsError.trim()
      : undefined;
  const readyCount = typeof raw.readyCount === "number" && Number.isFinite(raw.readyCount) ? raw.readyCount : undefined;
  const accountCount =
    typeof raw.accountCount === "number" && Number.isFinite(raw.accountCount) ? raw.accountCount : accountOrder.length;
  const apiKeyCount =
    typeof raw.apiKeyCount === "number" && Number.isFinite(raw.apiKeyCount)
      ? Math.max(0, Math.floor(raw.apiKeyCount))
      : undefined;
  const payerSummary = typeof raw.payerSummary === "string" && raw.payerSummary.trim() ? raw.payerSummary.trim() : undefined;
  return {
    id,
    name,
    isDefault,
    ...(revision !== undefined ? { revision } : {}),
    accountOrder,
    ...(disabledKinds ? { disabledKinds } : {}),
    strategy,
    ...(placement ? { placement } : {}),
    ...(allowedHarnessesPolicy ? { allowedHarnessesPolicy } : {}),
    ...(allowedHarnessesError ? { allowedHarnessesError } : {}),
    ...(harnessSignIns ? { harnessSignIns } : {}),
    ...(Array.isArray(raw.harnessSignInRefs) && raw.harnessSignInRefs.length === 0
      ? { harnessSignInsEmptied: true as const }
      : {}),
    ...(harnessSignInRefsError ? { harnessSignInRefsError } : {}),
    ...(readyCount !== undefined ? { readyCount } : {}),
    accountCount,
    ...(apiKeyCount !== undefined ? { apiKeyCount } : {}),
    ...(payerSummary ? { payerSummary } : {}),
  };
}

/** `agentPools` from `pools.list`: agent id to pool id, keeping only well-formed pairs. */
export function parseAgentPools(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [agentId, poolId] of Object.entries(raw)) {
    if (typeof poolId === "string" && poolId.trim()) out[agentId] = poolId.trim();
  }
  return out;
}

/** `unpooledProfileIds` from `pools.list`: deduplicated non-empty profile ids. */
export function parseUnpooledProfileIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isUnsupportedRpc(message: string | undefined): boolean {
  if (!message) return false;
  return /unknown method|not found|not implemented|unhandled method/i.test(message);
}

type PoolsGateway = Pick<GatewayClient, "request">;

export async function listAccountPools(gw: PoolsGateway): Promise<AccountPoolsListResult> {
  try {
    const res = await gw.request("pools.list", {});
    if (!res?.ok) {
      const msg = (res?.error as { message?: string } | undefined)?.message;
      if (!res || isUnsupportedRpc(msg)) {
        return {
          pools: [createFallbackDefaultPool()],
          defaultPoolId: DEFAULT_POOL_ID,
          agentPools: {},
          unpooledProfileIds: [],
          supported: false,
        };
      }
      throw new Error(msg ?? "pools.list failed");
    }
    const payload = res.payload as
      | { pools?: unknown; defaultPoolId?: unknown; agentPools?: unknown; unpooledProfileIds?: unknown; storeUnavailable?: unknown; poolsLost?: unknown }
      | undefined;
    if (!payload || !Array.isArray(payload.pools)) {
      return {
        pools: [createFallbackDefaultPool()],
        defaultPoolId: DEFAULT_POOL_ID,
        agentPools: {},
        unpooledProfileIds: [],
        supported: false,
      };
    }
    const pools = payload.pools
      .map((entry) => parseAccountPool(entry))
      .filter((entry): entry is AccountPool => entry !== null);
    const defaultPoolId =
      typeof payload.defaultPoolId === "string" && payload.defaultPoolId.trim()
        ? payload.defaultPoolId.trim()
        : DEFAULT_POOL_ID;
    if (pools.length === 0) {
      pools.push(createFallbackDefaultPool());
    }
    // Keep Default Pool first so selector tabs always lead with it.
    pools.sort((a, b) => (a.isDefault === b.isDefault ? 0 : a.isDefault ? -1 : 1));
    return {
      pools,
      defaultPoolId,
      agentPools: parseAgentPools(payload.agentPools),
      unpooledProfileIds: parseUnpooledProfileIds(payload.unpooledProfileIds),
      ...(payload.storeUnavailable === true ? { storeUnavailable: true } : {}),
      ...(payload.poolsLost === true ? { poolsLost: true } : {}),
      supported: true,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isUnsupportedRpc(msg)) {
      return {
        pools: [createFallbackDefaultPool()],
        defaultPoolId: DEFAULT_POOL_ID,
        agentPools: {},
        unpooledProfileIds: [],
        supported: false,
      };
    }
    throw err;
  }
}

export async function createAccountPool(gw: PoolsGateway, input: CreateAccountPoolInput): Promise<AccountPool> {
  const res = await gw.request("pools.create", {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.accountOrder !== undefined ? { accountOrder: input.accountOrder } : {}),
    ...(input.disabledKinds !== undefined ? { disabledKinds: input.disabledKinds } : {}),
    ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
    ...(input.placement !== undefined ? { placement: input.placement } : {}),
    ...(input.harnessSignInRefs !== undefined ? { harnessSignInRefs: input.harnessSignInRefs } : {}),
    ...(input.allowedHarnesses !== undefined ? { allowedHarnesses: input.allowedHarnesses } : {}),
  });
  if (!res?.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? "Could not create pool.");
  }
  const pool = parseAccountPool((res.payload as { pool?: unknown } | undefined)?.pool);
  if (!pool) {
    throw new Error("Gateway returned an invalid pool.");
  }
  return pool;
}

/** A pool reference returned by server refusals (`pool_remove_last_pool`, `pool_disconnect_confirm`). */
export type AccountPoolRef = { id: string; name: string };

/** An account a pool change would leave in no pool (`pool_remove_last_pool`, D-1207). */
export type PoolOrphan = { id: string; routerCopy?: true };

function parsePoolRefList(raw: unknown): AccountPoolRef[] {
  if (!Array.isArray(raw)) return [];
  const out: AccountPoolRef[] = [];
  for (const item of raw) {
    const rec = (item ?? {}) as { id?: unknown; name?: unknown };
    if (typeof rec.id === "string" && rec.id.trim()) {
      const id = rec.id.trim();
      const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
      out.push({ id, name });
    }
  }
  return out;
}

/**
 * The runtime refused a pool change because it would leave these accounts in no pool. Removing an account from its
 * last pool disconnects it, so the page asks once and disconnects them first.
 */
export class PoolOrphansError extends Error {
  readonly accounts: PoolOrphan[];
  readonly poolsByAccount?: Readonly<Record<string, AccountPoolRef[]>>;
  constructor(
    message: string,
    accounts: PoolOrphan[],
    poolsByAccount?: Readonly<Record<string, AccountPoolRef[]>>,
  ) {
    super(message);
    this.name = "PoolOrphansError";
    this.accounts = accounts;
    this.poolsByAccount = poolsByAccount;
  }
}

/** Read a `pool_disconnect_confirm` refusal from `onboard.auth.remove` or `providers.delete`. */
export function poolDisconnectConfirmOf(
  res: { ok?: boolean; error?: unknown } | undefined,
): { pools: AccountPoolRef[]; message: string } | undefined {
  const error = res?.error as { code?: string; message?: string; details?: { pools?: unknown } } | undefined;
  if (res?.ok || error?.code !== "pool_disconnect_confirm") return undefined;
  const pools = parsePoolRefList(error.details?.pools);
  if (pools.length === 0) return undefined;
  return {
    pools,
    message: error.message ?? "Confirm disconnecting this account from its pools.",
  };
}

/** Throw `PoolOrphansError` for a `pool_remove_last_pool` refusal; otherwise return. */
function throwIfOrphans(res: { ok?: boolean; error?: unknown } | undefined): void {
  const error = res?.error as
    | { code?: string; message?: string; details?: { accounts?: unknown; poolsByAccount?: unknown } }
    | undefined;
  if (res?.ok || error?.code !== "pool_remove_last_pool") return;
  const accounts = (Array.isArray(error.details?.accounts) ? error.details.accounts : [])
    .map((a: unknown) => {
      const rec = (a ?? {}) as { id?: unknown; routerCopy?: unknown };
      return typeof rec.id === "string" ? { id: rec.id, ...(rec.routerCopy === true ? { routerCopy: true as const } : {}) } : null;
    })
    .filter((a): a is PoolOrphan => a !== null);
  let poolsByAccount: Record<string, AccountPoolRef[]> | undefined;
  if (isRecord(error.details?.poolsByAccount)) {
    poolsByAccount = {};
    for (const [accountId, rawPools] of Object.entries(error.details.poolsByAccount)) {
      poolsByAccount[accountId] = parsePoolRefList(rawPools);
    }
  }
  throw new PoolOrphansError(error.message ?? "That would leave accounts in no pool.", accounts, poolsByAccount);
}

/**
 * The runtime refused `pools.update` because the pool changed since it was loaded (or its stored values are
 * unreadable). Carries the fresh pool row (`details.pool`) parsed with `parseAccountPool` so the editor can show
 * what changed and let the person redo their edit without a silent retry.
 */
export class PoolConflictError extends Error {
  readonly code = "pool_conflict" as const;
  readonly poolId: string;
  readonly currentRevision: string | null;
  readonly pool: AccountPool | null;
  constructor(
    message: string,
    opts: { poolId: string; currentRevision: string | null; pool: AccountPool | null },
  ) {
    super(message);
    this.name = "PoolConflictError";
    this.poolId = opts.poolId;
    this.currentRevision = opts.currentRevision;
    this.pool = opts.pool;
  }
}

/** Throw `PoolConflictError` for a `pool_conflict` refusal; otherwise return. */
function throwIfPoolConflict(res: { ok?: boolean; error?: unknown } | undefined, fallbackPoolId: string): void {
  const error = res?.error as
    | { code?: string; message?: string; details?: { poolId?: unknown; currentRevision?: unknown; pool?: unknown } }
    | undefined;
  if (res?.ok || error?.code !== "pool_conflict") return;
  const details = isRecord(error.details) ? error.details : undefined;
  const detailsPoolId =
    typeof details?.poolId === "string" && details.poolId.trim() ? details.poolId.trim() : undefined;
  const rawPool = details?.pool;
  let pool: AccountPool | null = null;
  if (
    isRecord(rawPool) &&
    Array.isArray(rawPool.accountOrder) &&
    "revision" in rawPool &&
    (rawPool.revision === null || (typeof rawPool.revision === "string" && rawPool.revision.trim().length > 0))
  ) {
    const parsed = parseAccountPool(rawPool);
    if (parsed && parsed.id === fallbackPoolId && (!detailsPoolId || parsed.id === detailsPoolId)) {
      pool = parsed;
    }
  }
  const poolId = detailsPoolId ?? pool?.id ?? fallbackPoolId;
  const currentRevision =
    details?.currentRevision === null
      ? null
      : typeof details?.currentRevision === "string" && details.currentRevision.trim()
        ? details.currentRevision.trim()
        : (pool?.revision ?? null);
  throw new PoolConflictError(
    error.message ?? "This pool changed since it was loaded. Reload the pool and try saving again.",
    { poolId, currentRevision, pool },
  );
}

export async function updateAccountPool(gw: PoolsGateway, input: UpdateAccountPoolInput): Promise<AccountPool> {
  if ((input.expectedRevision as unknown) === null) {
    throw new Error("This pool's saved settings could not be read and need repair before saving.");
  }
  const expectedRevision =
    typeof input.expectedRevision === "string" && input.expectedRevision.trim().length > 0
      ? input.expectedRevision.trim()
      : undefined;
  const res = await gw.request("pools.update", {
    id: input.id,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.accountOrder !== undefined ? { accountOrder: input.accountOrder } : {}),
    ...(input.disabledKinds !== undefined ? { disabledKinds: input.disabledKinds } : {}),
    ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
    ...(input.placement !== undefined ? { placement: input.placement } : {}),
    ...(input.harnessSignInRefs !== undefined ? { harnessSignInRefs: input.harnessSignInRefs } : {}),
    ...(input.allowedHarnesses !== undefined ? { allowedHarnesses: input.allowedHarnesses } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });
  throwIfPoolConflict(res, input.id);
  throwIfOrphans(res);
  if (!res?.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? "Could not update pool.");
  }
  const pool = parseAccountPool((res.payload as { pool?: unknown } | undefined)?.pool);
  if (!pool) {
    throw new Error("Gateway returned an invalid pool.");
  }
  return pool;
}

export async function deleteAccountPool(
  gw: PoolsGateway,
  id: string,
  poolName?: string,
): Promise<PoolDeleteRefusal | undefined> {
  const res = await gw.request("pools.delete", { id });
  const refusal = readPoolInUseRefusal(res, {
    poolId: id,
    ...(poolName ? { poolName } : {}),
  });
  if (refusal) return refusal;
  if (!res?.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? "Could not delete pool.");
  }
  return undefined;
}

export async function assignProjectAccountPools(
  gw: PoolsGateway,
  input: AssignProjectAccountPoolsInput,
): Promise<void> {
  const res = await gw.request("pools.assignProject", {
    projectId: input.projectId,
    ...(input.defaultPoolId !== undefined ? { defaultPoolId: input.defaultPoolId } : {}),
    ...(input.allowedPools !== undefined ? { allowedPools: input.allowedPools } : {}),
  });
  if (!res?.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? "Could not update project pools.");
  }
}

/** Set or clear an agent's own default pool (`agent_pools`); every chat of the agent follows it until the chat has its own. */
export async function assignAgentAccountPool(gw: PoolsGateway, input: AssignAgentAccountPoolInput): Promise<void> {
  const res = await gw.request("pools.assignAgent", { agentId: input.agentId, poolId: input.poolId });
  if (!res?.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? "Could not update the agent's pool.");
  }
}

/** Take an account out of one pool (and optionally others); refuses its last pool with `PoolOrphansError`. */
export async function removeAccountFromPool(
  gw: PoolsGateway,
  input: { profileId: string; poolId: string; alsoFromPoolIds?: readonly string[] },
): Promise<string[]> {
  const res = await gw.request("pools.removeAccount", {
    profileId: input.profileId,
    poolId: input.poolId,
    ...(input.alsoFromPoolIds && input.alsoFromPoolIds.length > 0 ? { alsoFromPoolIds: [...input.alsoFromPoolIds] } : {}),
  });
  throwIfOrphans(res);
  if (!res?.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? "Could not remove it from the pool.");
  }
  const removedFrom = (res.payload as { removedFrom?: unknown } | undefined)?.removedFrom;
  return Array.isArray(removedFrom) ? removedFrom.filter((p): p is string => typeof p === "string") : [];
}

/**
 * The pool the next new account of `providerId` joins (the pool open when a connect starts in Add an account).
 * Returns an error to show when the runtime refused or failed, since the account would then land in Default; an older
 * runtime without the method returns nothing (the account lands in Default there, as it always did).
 */
export async function setAccountAddTarget(
  gw: PoolsGateway,
  poolId: string | null,
  providerId?: string,
): Promise<string | undefined> {
  try {
    const res = await gw.request("pools.setAddTarget", { poolId, ...(providerId ? { providerId } : {}) });
    if (res?.ok) return undefined;
    const message = (res?.error as { message?: string } | undefined)?.message ?? "";
    return isUnsupportedRpc(message) ? undefined : message || "Arc could not note the pool for this account.";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return isUnsupportedRpc(message) ? undefined : message;
  }
}

export type UseAccountPoolsState = {
  pools: AccountPool[];
  defaultPoolId: string;
  /** Each agent's own default pool, by agent id. */
  agentPools: Record<string, string>;
  /** Eligible accounts currently in no pool. */
  unpooledProfileIds: string[];
  /** The runtime can't open its pool store, so a pool missing from `pools` isn't known to be deleted. */
  storeUnavailable: boolean;
  /** The pools were lost with their store and none was written since. */
  poolsLost: boolean;
  supported: boolean;
  loading: boolean;
  error: string | null;
  reload: () => Promise<AccountPoolsListResult | null>;
  setPools: React.Dispatch<React.SetStateAction<AccountPool[]>>;
  setUnpooledProfileIds: React.Dispatch<React.SetStateAction<string[]>>;
};

export function useAccountPools(): UseAccountPoolsState {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const [pools, setPools] = useState<AccountPool[]>(() => [createFallbackDefaultPool()]);
  const [defaultPoolId, setDefaultPoolId] = useState<string>(DEFAULT_POOL_ID);
  const [agentPools, setAgentPools] = useState<Record<string, string>>({});
  const [unpooledProfileIds, setUnpooledProfileIds] = useState<string[]>([]);
  const [storeUnavailable, setStoreUnavailable] = useState<boolean>(false);
  const [poolsLost, setPoolsLost] = useState<boolean>(false);
  const [supported, setSupported] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const genRef = useRef(0);

  const reload = useCallback(async (): Promise<AccountPoolsListResult | null> => {
    if (!connected) return null;
    const gen = ++genRef.current;
    try {
      const result = await listAccountPools(gw);
      if (gen !== genRef.current) return result;
      setPools(result.pools);
      setDefaultPoolId(result.defaultPoolId);
      setAgentPools(result.agentPools);
      setUnpooledProfileIds(result.unpooledProfileIds);
      setStoreUnavailable(result.storeUnavailable === true);
      setPoolsLost(result.poolsLost === true);
      setSupported(result.supported);
      setError(null);
      return result;
    } catch (err) {
      if (gen !== genRef.current) return null;
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [gw, connected]);

  useEffect(() => {
    if (!connected) return;
    void reload();
    const unsubConfig = gw.on("config.changed", () => void reload());
    // A pool write (an agent's or a project's pool) is announced as a routing table change. It moves the model-choice
    // revision, which gathers a burst of events into one bump: the lists follow it, not the raw event, so a busy
    // instance is not asked for pools.list once per event per mounted list.
    const unsubRouting = subscribeModelCatalogRevision(() => void reload());
    return () => {
      unsubConfig();
      unsubRouting();
    };
  }, [connected, gw, reload]);

  return {
    pools,
    defaultPoolId,
    agentPools,
    unpooledProfileIds,
    storeUnavailable,
    poolsLost,
    supported,
    loading,
    error,
    reload,
    setPools,
    setUnpooledProfileIds,
  };
}
