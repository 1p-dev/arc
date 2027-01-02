/**
 * Gateway RPC handlers for Unified Account Pools (`pools.*`).
 *
 * Wire contract (shared with Admin Accounts & Pools UI):
 * - `pools.list` (READ): `{ pools: PoolListRow[], defaultPoolId: "default", agentPools: Record<agentId, poolId>, unpooledProfileIds: string[], storeUnavailable?: true, poolsLost?: true }`;
 *   a row is `AccountPool & { revision: string | null; readyCount?: number; accountCount: number; apiKeyCount: number; payerSummary: string }`,
 *   the payer in the words the cross-payer card uses (`describePoolPayer`); `unpooledProfileIds` lists eligible
 *   pool-member accounts not currently in any pool (e.g. newly synced router accounts awaiting placement on multi-pool installs);
 *   `storeUnavailable` says the pool store can't be opened, so the list is Default Pool alone and a pool missing from it
 *   is not known to be deleted; `poolsLost` says the store was lost and recreated empty, until the operator writes pools
 *   again: any such write, a project's pools included, ends that state for the whole install
 * - `pools.create` (WRITE): `{ name?, accountOrder?, disabledKinds?, strategy?, placement?, harnessSignInRefs?, allowedHarnesses? }` -> `{ pool: PoolListRow }`
 * - `pools.update` (WRITE): `{ id, name?, accountOrder?, disabledKinds?, strategy?, placement?, harnessSignInRefs?, allowedHarnesses?, expectedRevision? }` -> `{ pool: PoolListRow }`
 *   (refuses with `pool_conflict` and `details: { poolId, currentRevision, pool }` when `expectedRevision` does not match or stored values are unreadable)
 * - `pools.delete` (WRITE): `{ id }` -> `{ ok: true }` (refuses `id === "default"`, refuses legacy `moveOrphansTo` with `invalid_params`, and refuses while anything uses the pool with `pool_in_use`)
 * - `pools.assignProject` (ADMIN): `{ projectId, allowedPools?, defaultPoolId? }` -> `{ ok: true }`
 * - `pools.assignAgent` (ADMIN): `{ agentId, poolId }` -> `{ ok: true }`
 * - `pools.removeAccount` (WRITE): `{ profileId, poolId, alsoFromPoolIds? }` -> `{ removedFrom: string[] }`
 * - `pools.setAddTarget` (WRITE): `{ poolId: string | null, providerId? }` -> `{ target: { poolId, expiresAt, providerId? } | null }`
 *
 * A successful `pools.assignProject` or `pools.assignAgent` changes the pool of every chat of that project or agent
 * that has none of its own, so it emits the `route.table_updated` route event (`routing.event` on the socket): the
 * channel every open chip, Chat settings page and model picker already re-reads routing on.
 *
 * No pool method leaves an account in no pool (removing an account from its last pool disconnects it). An update or
 * remove that would refuses with `pool_remove_last_pool` and `details.accounts` naming them, and changes nothing; the
 * UI then disconnects them through `onboard.auth.remove`, which asks its own questions. Deleting a pool never moves
 * accounts or clears references: it refuses with `pool_in_use` naming every project, agent, harness binding, non-ended
 * session, live API key, and exclusive account that still uses it.
 */

import { listAgentHarnesses, type AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { isCredentialExtensionInstalled } from "../../agents/auth-profiles/extension-ready.js";
import { resolveMachineSignInRef } from "../../agents/auth-profiles/machine-sign-in-credential.js";
import type { PlacementStrategy } from "../../agents/auth-profiles/placer.js";
import { listPoolMemberCandidates, reconcileAccountPoolMembership } from "../../agents/auth-profiles/pool-members.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { resolveProjectIdsForAgentIds } from "../../agents/harnesses/machine-sign-in-usage.js";
import { readOperatorDisabledProviderIds } from "../../agents/model-selection.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { switchedOffRouterOf } from "../../agents/providers/switched-off.js";
import { describePoolPayer, emptyDefaultFailClosedPool } from "../../agents/routing/active-pool.js";
import { emitRouteEvent } from "../../agents/routing/events.js";
import { isRoutingStorePoolsLost } from "../../agents/routing/pool-fence-seen.js";
import {
  type AccountPoolRef,
  clearAccountAddTargetForPool,
  normalizeAddTargetProviderId,
  poolsContainingProfiles,
  writeAccountAddTarget,
} from "../../agents/routing/pool-membership.js";
import {
  finishOperatorPoolsWrite,
  formatPoolLogId,
  formatPoolLogOrder,
} from "../../agents/routing/pool-operator-write.js";
import {
  buildPoolInUseRefusal,
  formatPoolUsersUnreadableMessage,
  listAccountPoolUsers,
  POOL_IN_USE,
} from "../../agents/routing/pool-users.js";
import {
  type AccountPool,
  AccountPoolConflictError,
  type AccountPoolConflictReason,
  AccountPoolMissingError,
  type AccountPoolStrategy,
  buildDefaultPoolAccountOrder,
  clearAgentPool,
  computeAccountPoolRevision,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  deleteAccountPool,
  listAccountPools,
  listAccountPoolsWithRevision,
  listAgentPools,
  matchesAccountPoolExpected,
  normalizeAccountPoolAllowedHarnesses,
  normalizeAccountPoolDisabledKinds,
  normalizeAccountPoolHarnessSignInRefs,
  normalizeAccountPoolId,
  normalizeAccountPoolOrder,
  normalizeAccountPoolPlacement,
  normalizeAccountPoolStrategy,
  type PoolAllowedHarnessesPolicy,
  type PoolHarnessId,
  readAccountPool,
  readAccountPoolWithRevision,
  removeProfileFromNamedAccountPools,
  resolvePoolAllowedHarnessesPolicy,
  seedDefaultAccountPoolFromLegacy,
  writeAccountPool,
  writeAgentPool,
} from "../../agents/routing/pools-store.js";
import { assignProjectAccountPools } from "../../agents/routing/project-pool-assign.js";
import { effectiveAllowedPoolsForProject, normalizePoolRuleRef } from "../../agents/routing/session-pool-rule.js";
import { openRoutingStoreHandle, readRoutingTable } from "../../agents/routing/store.js";
import { appCallerKey } from "../../apps/permissions/index.js";
import {
  hasTerminalOAuthRefreshEvidence,
  isOperatorDisableActive,
  isProviderSwitchedOff,
} from "../../canon/availability.js";
import {
  HARNESS_IDS,
  type HarnessId,
  isMachineSignedInHarness,
  ownSignInProviderOf,
} from "../../canon/harnesses/index.js";
import {
  type MachineSignInStatus,
  machineSignInProfileId,
  machineSignInTargetOfProfile,
  parseMachineSignInRef,
} from "../../canon/machine-sign-in.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listMachines } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { resolveAvailableProviders } from "../../plugins/providers.runtime.js";
import { listProjectIdsForEntities, listProjects } from "../../projects/store.js";
import { countLiveApiKeysByPool } from "../api-keys-store.js";
import { isPlatformCallerClient } from "../platform-caller.js";
import { GATEWAY_CLIENT_IDS, normalizeGatewayClientId } from "../protocol/client-info.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { withholdsSessionTarget } from "../session-target-access.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";

const log = createSubsystemLogger("gateway/pools");

const WEB_APP_CLIENTS = new Set<string>([
  GATEWAY_CLIENT_IDS.WEBCHAT_UI,
  GATEWAY_CLIENT_IDS.CONTROL_UI,
  GATEWAY_CLIENT_IDS.WEBCHAT,
]);

function poolClientActor(client: Parameters<GatewayRequestHandler>[0]["client"]): string {
  const app = formatPoolLogId(appCallerKey(client));
  const rawId = client?.connect?.client?.id;
  const normalizedId = normalizeGatewayClientId(rawId);
  const id = formatPoolLogId(normalizedId ?? rawId);
  const who = app
    ? app
    : normalizedId && WEB_APP_CLIENTS.has(normalizedId)
      ? "owner-web-app"
      : `owner:${id ?? "unknown"}`;
  return `by=${who}`;
}

const OWNER_ONLY_POOL_WRITE =
  "Account pool changes are owner-only; non-owner callers cannot change which accounts pay.";

function requireOwnerForPoolWrite(
  client: Parameters<GatewayRequestHandler>[0]["client"],
  respond: Parameters<GatewayRequestHandler>[0]["respond"],
): boolean {
  if (isOwnerOperatorCaller(client)) {
    return true;
  }
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, OWNER_ONLY_POOL_WRITE, { details: { code: "owner_only" } }),
  );
  return false;
}

export type PoolHarnessSignInRefView = {
  profileId: string;
  provider: string;
  nodeId: string;
  home?: string;
  status: MachineSignInStatus | "unavailable";
  available: boolean;
};

export type PoolHarnessSignInStatus = "none" | "available" | "partial" | "unavailable" | "invalid";

export type PoolListRow = AccountPool & {
  /** Canonical content revision hash for optimistic concurrency on `pools.update`, or `null` when stored values are unreadable/invalid. */
  revision: string | null;
  readyCount?: number;
  accountCount: number;
  /** Number of live non-seat API keys bound to this pool. */
  apiKeyCount: number;
  /** Who pays for the pool, from the one helper the cross-payer card uses (`describePoolPayer`). */
  payerSummary: string;
  /** Worked-out fail-closed allowed-harnesses policy (`all-compatible` | `restricted` | `invalid`). */
  allowedHarnessesPolicy: PoolAllowedHarnessesPolicy;
  /** Resolved status for each stored `harnessSignInRefs` entry (missing sign-ins stay stored and read as unavailable). */
  harnessSignIns?: PoolHarnessSignInRefView[];
  /** Software-caller-only count of configured harness sign-ins (omitted for operator callers). */
  harnessSignInCount?: number;
  /** Software-caller-only aggregate harness sign-in status (omitted for operator callers). */
  harnessSignInStatus?: PoolHarnessSignInStatus;
};

const SOFTWARE_CALLER_INVALID_ALLOWED_HARNESSES_REASON = "Stored allowed harnesses policy is invalid.";

function summarizePoolHarnessSignInStatus(
  harnessSignIns: readonly PoolHarnessSignInRefView[] | undefined,
  hasReadError: boolean,
): PoolHarnessSignInStatus {
  if (hasReadError) {
    return "invalid";
  }
  if (!harnessSignIns || harnessSignIns.length === 0) {
    return "none";
  }
  const availableCount = harnessSignIns.filter((entry) => entry.available).length;
  if (availableCount === harnessSignIns.length) {
    return "available";
  }
  return availableCount > 0 ? "partial" : "unavailable";
}

function buildPoolListRow(params: {
  pool: AccountPool;
  revision: string | null;
  store: AuthProfileStore | null;
  apiKeyCounts: ReadonlyMap<string, number>;
  now: number;
  redactSignInDetails?: boolean;
}): PoolListRow {
  const { pool, revision, store, apiKeyCounts, now, redactSignInDetails } = params;
  const accountOrder = filterOutMachineProfiles(pool.accountOrder, store);
  const visiblePool = accountOrder.length === pool.accountOrder.length ? pool : { ...pool, accountOrder };
  const rawAllowedHarnessesPolicy = resolvePoolAllowedHarnessesPolicy(visiblePool);
  const harnessSignIns = resolvePoolHarnessSignIns(visiblePool.harnessSignInRefs, store, now);

  if (redactSignInDetails) {
    const {
      allowedHarnesses: _rawAllowedHarnesses,
      allowedHarnessesError: _rawAllowedHarnessesError,
      harnessSignInRefs: _rawHarnessSignInRefs,
      harnessSignInRefsError: rawHarnessSignInRefsError,
      ...safePool
    } = visiblePool;
    const allowedHarnessesPolicy: PoolAllowedHarnessesPolicy =
      rawAllowedHarnessesPolicy.mode === "invalid"
        ? { mode: "invalid", reason: SOFTWARE_CALLER_INVALID_ALLOWED_HARNESSES_REASON }
        : rawAllowedHarnessesPolicy;
    return {
      ...safePool,
      ...(allowedHarnessesPolicy.mode === "restricted"
        ? { allowedHarnesses: [...allowedHarnessesPolicy.harnesses] }
        : {}),
      ...(rawAllowedHarnessesPolicy.mode === "invalid"
        ? { allowedHarnessesError: SOFTWARE_CALLER_INVALID_ALLOWED_HARNESSES_REASON }
        : {}),
      allowedHarnessesPolicy,
      revision,
      accountCount: accountOrder.length,
      readyCount: countReadyAccounts(accountOrder, store, now),
      apiKeyCount: apiKeyCounts.get(pool.id) ?? 0,
      payerSummary: describePoolPayer(visiblePool),
      harnessSignInCount: harnessSignIns?.length ?? 0,
      harnessSignInStatus: summarizePoolHarnessSignInStatus(harnessSignIns, Boolean(rawHarnessSignInRefsError)),
    };
  }

  const { allowedHarnesses: _rawAllowedHarnesses, ...poolWithoutRawAllowed } = visiblePool;
  return {
    ...poolWithoutRawAllowed,
    ...(rawAllowedHarnessesPolicy.mode === "restricted"
      ? { allowedHarnesses: [...rawAllowedHarnessesPolicy.harnesses] }
      : {}),
    allowedHarnessesPolicy: rawAllowedHarnessesPolicy,
    revision,
    accountCount: accountOrder.length,
    readyCount: countReadyAccounts(accountOrder, store, now),
    apiKeyCount: apiKeyCounts.get(pool.id) ?? 0,
    payerSummary: describePoolPayer(visiblePool),
    ...(harnessSignIns ? { harnessSignIns } : {}),
  };
}

function resolvePoolHarnessSignIns(
  refs: readonly string[] | undefined,
  store: AuthProfileStore | null,
  now: number,
): PoolHarnessSignInRefView[] | undefined {
  if (!refs || refs.length === 0) {
    return undefined;
  }
  return refs.map((profileId) => {
    const parsed = parseMachineSignInRef(profileId, { requireRegisteredProvider: false });
    const provider = parsed?.provider ?? profileId.slice(0, Math.max(0, profileId.indexOf(":")));
    const nodeId = parsed?.nodeId ?? "";
    const home = parsed?.home;
    const cred = resolveMachineSignInRef(profileId, store);
    if (!cred) {
      return {
        profileId,
        provider,
        nodeId,
        ...(home ? { home } : {}),
        status: "unavailable",
        available: false,
      };
    }
    const operatorDisabled = isOperatorDisableActive(store?.operatorDisabled?.[profileId], now);
    const available = cred.status === "signed-in" && !operatorDisabled;
    return {
      profileId,
      provider,
      nodeId,
      ...(home ? { home } : {}),
      status: cred.status,
      available,
    };
  });
}

function safeCountLiveApiKeysByPool(now: number): Map<string, number> {
  try {
    return countLiveApiKeysByPool(now);
  } catch (err) {
    log.warn(`evt=pool-api-key-counts-unread error=${String(err)}`);
    return new Map();
  }
}

function safeReadAuthStore(): AuthProfileStore | null {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

function isMachineProfileId(store: AuthProfileStore | null, profileId: string): boolean {
  return store?.profiles?.[profileId]?.type === "machine";
}

function filterOutMachineProfiles(accountOrder: readonly string[], store: AuthProfileStore | null): string[] {
  if (!store?.profiles) {
    return [...accountOrder];
  }
  return accountOrder.filter((id) => !isMachineProfileId(store, id));
}

function nonMachineProfileIds(store: AuthProfileStore | null): string[] {
  if (!store?.profiles) {
    return [];
  }
  return Object.keys(store.profiles).filter((id) => !isMachineProfileId(store, id));
}

function nonMachineAccountOrderByProvider(store: AuthProfileStore | null): Record<string, string[]> | undefined {
  if (!store?.order) {
    return undefined;
  }
  const out: Record<string, string[]> = {};
  for (const [provider, ids] of Object.entries(store.order)) {
    const filtered = filterOutMachineProfiles(ids, store);
    if (filtered.length > 0) {
      out[provider] = filtered;
    }
  }
  return out;
}

export const POOL_REMOVE_LAST_POOL = "pool_remove_last_pool";
export const POOL_CONFLICT = "pool_conflict";
export { POOL_IN_USE };

const POOL_DELETE_MOVE_ORPHANS_REMOVED = "Pool delete no longer moves accounts; move them to another pool first.";

function refusePoolConflict(
  respond: Parameters<GatewayRequestHandler>[0]["respond"],
  params: {
    poolId: string;
    reason: AccountPoolConflictReason;
    currentPool: AccountPool;
    currentRevision: string | null;
    store: AuthProfileStore | null;
  },
): void {
  const now = Date.now();
  const apiKeyCounts = safeCountLiveApiKeysByPool(now);
  const pool = buildPoolListRow({
    pool: params.currentPool,
    revision: params.currentRevision,
    store: params.store,
    apiKeyCounts,
    now,
  });
  respond(false, undefined, {
    code: POOL_CONFLICT,
    message:
      params.reason === "unreadable"
        ? "This pool has unreadable or invalid stored values and needs repair. Reload the pool to review and repair it."
        : "This pool changed since it was loaded. Reload the pool and try saving again.",
    details: {
      poolId: params.poolId,
      currentRevision: params.currentRevision,
      pool,
    },
  });
}

export type PoolOrphan = { id: string; routerCopy?: true };

/**
 * The accounts a change would leave in no pool: eligible accounts (`listPoolMemberCandidates`) that sit in some pool
 * now and in none after. `next` maps each changed pool to its new list, or to `null` when it is deleted.
 */
export function orphansOfPoolChange(next: ReadonlyMap<string, readonly string[] | null>): PoolOrphan[] {
  const pools = listAccountPools();
  const after = new Map<string, readonly string[]>();
  for (const pool of pools) {
    const changed = next.get(pool.id);
    if (changed === null) {
      continue;
    }
    after.set(pool.id, changed ?? pool.accountOrder);
  }
  const before = new Set(pools.flatMap((pool) => pool.accountOrder));
  const stillPooled = new Set([...after.values()].flat());
  const store = safeReadAuthStore();
  const orphans: PoolOrphan[] = [];
  for (const candidate of listPoolMemberCandidates()) {
    if (isMachineProfileId(store, candidate.id)) {
      continue;
    }
    if (before.has(candidate.id) && !stillPooled.has(candidate.id)) {
      orphans.push({ id: candidate.id, ...(candidate.routerCopy ? { routerCopy: true as const } : {}) });
    }
  }
  return orphans;
}

function refuseOrphans(respond: Parameters<GatewayRequestHandler>[0]["respond"], orphans: PoolOrphan[]): void {
  const poolsByAccount: Record<string, AccountPoolRef[]> = {};
  for (const orphan of orphans) {
    poolsByAccount[orphan.id] = poolsContainingProfiles([orphan.id]);
  }
  respond(false, undefined, {
    code: POOL_REMOVE_LAST_POOL,
    message:
      `${orphans.map((o) => o.id).join(", ")} would be in no pool. Removing an account from its last pool ` +
      "disconnects it, which the operator confirms on Accounts.",
    details: { accounts: orphans, poolsByAccount },
  });
}

function countReadyAccounts(accountOrder: readonly string[], store: AuthProfileStore | null, now: number): number {
  if (!store?.profiles) {
    return 0;
  }
  const switchedOff = readOperatorDisabledProviderIds();
  let ready = 0;
  for (const profileId of accountOrder) {
    const cred = store.profiles[profileId];
    if (!cred || isMachineProfileId(store, profileId)) {
      continue;
    }
    // The same installed check the availability verdict routes on: an account whose
    // extension is unmounted keeps its pool place but serves nothing.
    if (!isCredentialExtensionInstalled(cred)) {
      continue;
    }
    if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
      continue;
    }
    if (
      isProviderSwitchedOff(cred.provider, switchedOff, normalizeProviderIdForAuth) ||
      switchedOffRouterOf(store, profileId, switchedOff) !== undefined
    ) {
      continue;
    }
    if (hasTerminalOAuthRefreshEvidence(store.usageStats?.[profileId]?.oauthRefreshFailure)) {
      continue;
    }
    if (isProfileInCooldown(store, profileId, now)) {
      continue;
    }
    if (isVirtualAccountCredential(cred) && cred.display?.status === "not_serving") {
      continue;
    }
    ready += 1;
  }
  return ready;
}

function synthesizeDefaultPool(store: AuthProfileStore | null): AccountPool {
  let providerOrder: string[] = [];
  try {
    providerOrder = readRoutingTable().providerOrder ?? [];
  } catch {
    providerOrder = [];
  }
  const accountOrder = filterOutMachineProfiles(
    buildDefaultPoolAccountOrder({
      providerOrder,
      accountOrderByProvider: nonMachineAccountOrderByProvider(store),
      allProfileIds: nonMachineProfileIds(store),
      resolveProvider: (id) => store?.profiles?.[id]?.provider,
    }),
    store,
  );
  return {
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder,
    strategy: { kind: "inherit" },
  };
}

function ensureDefaultPoolSeeded(store: AuthProfileStore | null): AccountPool {
  const existing = readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
  if (existing) {
    return existing;
  }
  if (isRoutingStorePoolsLost()) {
    return writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
  }
  const seeded = seedDefaultAccountPoolFromLegacy({
    accountOrderByProvider: nonMachineAccountOrderByProvider(store),
    allProfileIds: nonMachineProfileIds(store),
    resolveProvider: (id) => store?.profiles?.[id]?.provider,
  });
  return seeded.pool ?? synthesizeDefaultPool(store);
}

/** Generate the next default pool name (`"Pool #2"`, `"Pool #3"`, ...) avoiding collisions. */
export function nextAutoPoolName(existing: readonly Pick<AccountPool, "name">[]): string {
  const taken = new Set(existing.map((pool) => pool.name.trim().toLowerCase()));
  let num = Math.max(2, existing.length + 1);
  while (taken.has(`pool #${num}`)) {
    num += 1;
  }
  return `Pool #${num}`;
}

/** Generate a unique valid slug ID for a newly created pool. */
export function generateUniquePoolId(name: string, existingIds: ReadonlySet<string>): string {
  const baseRaw = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
  const base = !baseRaw || baseRaw === DEFAULT_ACCOUNT_POOL_ID ? "pool" : baseRaw;
  if (!existingIds.has(base) && base !== DEFAULT_ACCOUNT_POOL_ID) {
    return base;
  }
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

function poolExists(poolId: string): boolean {
  if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
    return true;
  }
  return Boolean(readAccountPool(poolId));
}

function listUnpooledProfileIds(
  pools: readonly Pick<AccountPool, "accountOrder">[],
  store: AuthProfileStore | null,
): string[] {
  const pooled = new Set<string>();
  for (const pool of pools) {
    for (const id of pool.accountOrder) {
      pooled.add(id);
    }
  }
  let candidates: ReturnType<typeof listPoolMemberCandidates>;
  try {
    candidates = listPoolMemberCandidates(store ? { store } : undefined);
  } catch {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.id) || pooled.has(candidate.id) || isMachineProfileId(store, candidate.id)) {
      continue;
    }
    seen.add(candidate.id);
    out.push(candidate.id);
  }
  return out;
}

export type LegacySignInMigrationReviewItem = {
  profileId: string;
  harness: HarnessId;
  provider: string;
  nodeId: string;
  computerName?: string;
  home?: string;
  email?: string;
  agentIds: string[];
  projectIds: string[];
  inferredPoolIds: string[];
  status: "inferred" | "ambiguous";
  reason: string;
};

/**
 * Read-only review summary of legacy fixed machine sign-in bindings and unreferenced machine sign-ins
 * that are not yet explicitly listed in any pool's `harnessSignInRefs`.
 * Never mutates pools or seeds Default Pool; ambiguous ownership stays out of automatic migration.
 */
export function buildLegacySignInMigrationReview(params?: {
  pools?: readonly AccountPool[];
  agentPools?: Readonly<Record<string, string>>;
  store?: AuthProfileStore | null;
  harnesses?: readonly AgentHarnessRow[];
  machines?: readonly MachineRecord[];
  projects?: ReturnType<typeof listProjects>;
  listProjectIdsForAgents?: (agentIds: readonly string[]) => Map<string, string[]>;
  resolveProjectIds?: typeof resolveProjectIdsForAgentIds;
}): LegacySignInMigrationReviewItem[] {
  try {
    return buildLegacySignInMigrationReviewUnwrapped(params);
  } catch (err) {
    log.warn(`evt=legacy-sign-in-review-failed error=${String(err)}`);
    return [];
  }
}

function buildLegacySignInMigrationReviewUnwrapped(params?: {
  pools?: readonly AccountPool[];
  agentPools?: Readonly<Record<string, string>>;
  store?: AuthProfileStore | null;
  harnesses?: readonly AgentHarnessRow[];
  machines?: readonly MachineRecord[];
  projects?: ReturnType<typeof listProjects>;
  listProjectIdsForAgents?: (agentIds: readonly string[]) => Map<string, string[]>;
  resolveProjectIds?: typeof resolveProjectIdsForAgentIds;
}): LegacySignInMigrationReviewItem[] {
  let pools: readonly AccountPool[];
  try {
    pools = params?.pools ?? listAccountPools();
  } catch {
    return [];
  }
  const poolById = new Map(pools.map((pool) => [pool.id, pool]));
  const explicitPoolsByRef = new Map<string, string[]>();
  for (const pool of pools) {
    for (const ref of pool.harnessSignInRefs ?? []) {
      const list = explicitPoolsByRef.get(ref) ?? [];
      list.push(pool.id);
      explicitPoolsByRef.set(ref, list);
    }
  }

  let agentPools: Readonly<Record<string, string>>;
  try {
    agentPools = params?.agentPools ?? listAgentPools();
  } catch {
    agentPools = {};
  }

  let harnesses: readonly AgentHarnessRow[];
  try {
    harnesses = params?.harnesses ?? listAgentHarnesses();
  } catch {
    harnesses = [];
  }

  let machines: readonly MachineRecord[];
  try {
    machines = params?.machines ?? listMachines();
  } catch {
    machines = [];
  }
  const machineByName = new Map(machines.map((m) => [m.name.trim().toLowerCase(), m]));
  const machineByNodeId = new Map(machines.flatMap((m) => (m.kind === "sidekick" ? ([[m.nodeId, m]] as const) : [])));

  let projects: ReturnType<typeof listProjects>;
  try {
    projects = params?.projects ?? listProjects();
  } catch {
    projects = [];
  }
  const projectById = new Map(projects.map((p) => [p.id, p]));

  const store = params?.store !== undefined ? params.store : safeReadAuthStore();

  type BindingGroup = {
    profileId: string;
    harness: HarnessId;
    provider: string;
    nodeId: string;
    computerName?: string;
    home?: string;
    agentIds: string[];
  };
  const groups = new Map<string, BindingGroup>();
  for (const row of harnesses) {
    if (!isMachineSignedInHarness(row.harness) || !row.machine) {
      continue;
    }
    const provider = ownSignInProviderOf(row.harness);
    const machine = machineByName.get(row.machine.trim().toLowerCase());
    if (!provider || !machine || machine.kind !== "sidekick") {
      continue;
    }
    const home = row.signInHome || undefined;
    const profileId = machineSignInProfileId(machine.nodeId, provider, home);
    const existing = groups.get(profileId);
    if (existing) {
      if (!existing.agentIds.includes(row.agentId)) {
        existing.agentIds.push(row.agentId);
      }
    } else {
      groups.set(profileId, {
        profileId,
        harness: row.harness,
        provider,
        nodeId: machine.nodeId,
        computerName: machine.name,
        ...(home ? { home } : {}),
        agentIds: [row.agentId],
      });
    }
  }

  // Also surface stored machine sign-in credentials referenced by neither any agent nor any pool.
  if (store?.profiles) {
    const harnessByProvider = new Map<string, HarnessId>();
    for (const h of HARNESS_IDS) {
      const p = ownSignInProviderOf(h);
      if (p) {
        harnessByProvider.set(p, h);
      }
    }
    for (const profileId of Object.keys(store.profiles)) {
      if (groups.has(profileId) || explicitPoolsByRef.has(profileId)) {
        continue;
      }
      const cred = resolveMachineSignInRef(profileId, store);
      if (!cred) {
        continue;
      }
      const harness = harnessByProvider.get(cred.provider);
      const target = machineSignInTargetOfProfile(profileId, cred.provider);
      if (!harness || !target) {
        continue;
      }
      const machine = machineByNodeId.get(target.nodeId);
      groups.set(profileId, {
        profileId,
        harness,
        provider: cred.provider,
        nodeId: target.nodeId,
        ...(machine ? { computerName: machine.name } : {}),
        ...(target.home ? { home: target.home } : {}),
        agentIds: [],
      });
    }
  }

  const allAgentIds = [...new Set([...groups.values()].flatMap((g) => g.agentIds))];
  let linksByAgent = new Map<string, string[]>();
  if (allAgentIds.length > 0) {
    try {
      linksByAgent = params?.listProjectIdsForAgents
        ? params.listProjectIdsForAgents(allAgentIds)
        : listProjectIdsForEntities("agent", allAgentIds);
    } catch {
      linksByAgent = new Map();
    }
  }

  const inferPoolForAgentInProject = (agentId: string, projectId: string): string => {
    const project = projectById.get(projectId);
    const hasPolicy = Boolean(project?.defaultPoolId?.trim()) || (project?.allowedPools?.length ?? 0) > 0;
    const allowed = hasPolicy ? effectiveAllowedPoolsForProject(project) : undefined;
    const agentPool = normalizePoolRuleRef(agentPools[agentId.trim().toLowerCase()]);
    if (agentPool && (!allowed || allowed.includes(agentPool))) {
      return agentPool;
    }
    const defaultPoolId = project?.defaultPoolId?.trim();
    if (defaultPoolId) {
      return normalizePoolRuleRef(defaultPoolId) ?? defaultPoolId;
    }
    if (allowed && allowed.length > 0) {
      return allowed[0];
    }
    return DEFAULT_ACCOUNT_POOL_ID;
  };

  const resolveProjects = params?.resolveProjectIds ?? resolveProjectIdsForAgentIds;
  const review: LegacySignInMigrationReviewItem[] = [];
  for (const group of groups.values()) {
    if (explicitPoolsByRef.has(group.profileId)) {
      continue;
    }
    const cred = resolveMachineSignInRef(group.profileId, store);
    const email = cred?.email?.trim() || undefined;
    const projectIds = group.agentIds.length > 0 ? resolveProjects(group.agentIds, linksByAgent) : [];
    const inferredPoolSet = new Set<string>();
    for (const agentId of group.agentIds) {
      const agentProjects = resolveProjects([agentId], linksByAgent);
      for (const projectId of agentProjects) {
        inferredPoolSet.add(inferPoolForAgentInProject(agentId, projectId));
      }
    }
    const inferredPoolIds = [...inferredPoolSet].toSorted();
    let status: "inferred" | "ambiguous";
    let reason: string;
    if (group.agentIds.length === 0) {
      status = "ambiguous";
      reason = "Stored machine sign-in has no assigned agent or pool membership; review before adding to a pool.";
    } else if (inferredPoolIds.length !== 1) {
      status = "ambiguous";
      reason = `Used by agents spanning multiple pools (${inferredPoolIds.join(", ")}); keep out of Auto until explicitly assigned.`;
    } else {
      const targetPool = poolById.get(inferredPoolIds[0]);
      if (targetPool && (targetPool.harnessSignInRefsError || targetPool.harnessSignInRefs !== undefined)) {
        status = "ambiguous";
        reason = `Pool "${targetPool.name}" already defines explicit harness sign-ins that exclude this sign-in; review explicitly.`;
      } else {
        status = "inferred";
        reason = `Used only within pool "${targetPool?.name ?? inferredPoolIds[0]}"; confirm to add explicitly to that pool.`;
      }
    }
    review.push({
      profileId: group.profileId,
      harness: group.harness,
      provider: group.provider,
      nodeId: group.nodeId,
      ...(group.computerName ? { computerName: group.computerName } : {}),
      ...(group.home ? { home: group.home } : {}),
      ...(email ? { email } : {}),
      agentIds: [...group.agentIds].toSorted(),
      projectIds,
      inferredPoolIds,
      status,
      reason,
    });
  }
  return review.toSorted((a, b) => a.profileId.localeCompare(b.profileId));
}

const listPools: GatewayRequestHandler = ({ respond, client }) => {
  try {
    const store = safeReadAuthStore();
    const now = Date.now();
    const stored = listAccountPoolsWithRevision();
    const hasDefault = stored.some((entry) => entry.pool.id === DEFAULT_ACCOUNT_POOL_ID);
    const defaultFallback = isRoutingStorePoolsLost() ? emptyDefaultFailClosedPool() : synthesizeDefaultPool(store);
    const entries = hasDefault
      ? stored
      : [{ pool: defaultFallback, revision: computeAccountPoolRevision(defaultFallback) }, ...stored];
    const apiKeyCounts = safeCountLiveApiKeysByPool(now);
    const redactSignInDetails = isPlatformCallerClient(client) || withholdsSessionTarget(client);
    const rows: PoolListRow[] = entries.map(({ pool, revision }) =>
      buildPoolListRow({ pool, revision, store, apiKeyCounts, now, redactSignInDetails }),
    );
    const unpooledProfileIds = listUnpooledProfileIds(rows, store);
    // Only a store that can't be opened: one recreated empty has lost its pools, and the operator sets them again.
    const storeUnavailable = !openRoutingStoreHandle();
    const poolsLost = isRoutingStorePoolsLost();
    const agentPools = listAgentPools();
    const legacySignInReview = redactSignInDetails
      ? []
      : buildLegacySignInMigrationReview({
          pools: entries.map((entry) => entry.pool),
          agentPools,
          store,
        });
    // Every agent's own pool (bounded by agent count), so Agent settings read the binding without a request each.
    respond(
      true,
      {
        pools: rows,
        defaultPoolId: DEFAULT_ACCOUNT_POOL_ID,
        agentPools,
        unpooledProfileIds,
        ...(legacySignInReview.length > 0 ? { legacySignInReview } : {}),
        ...(storeUnavailable ? { storeUnavailable: true as const } : {}),
        ...(poolsLost ? { poolsLost: true as const } : {}),
      },
      undefined,
    );
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const createPool: GatewayRequestHandler = ({ params, respond, client }) => {
  if (!requireOwnerForPoolWrite(client, respond)) {
    return;
  }
  try {
    const store = safeReadAuthStore();
    ensureDefaultPoolSeeded(store);
    const existing = listAccountPools();
    const existingIds = new Set(existing.map((pool) => pool.id));

    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    const name = rawName || nextAutoPoolName(existing);
    if (name.length > 120) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Pool name must be 120 characters or fewer."));
      return;
    }
    const id = generateUniquePoolId(name, existingIds);

    if (params.accountOrder !== undefined && !Array.isArray(params.accountOrder)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "accountOrder must be an array of profile IDs."),
      );
      return;
    }
    const accountOrder = Array.isArray(params.accountOrder)
      ? filterOutMachineProfiles(normalizeAccountPoolOrder(params.accountOrder), store)
      : [];
    const disabledKinds =
      params.disabledKinds !== undefined ? normalizeAccountPoolDisabledKinds(params.disabledKinds) : undefined;

    let strategy: AccountPoolStrategy = { kind: "inherit" };
    if (params.strategy !== undefined) {
      try {
        strategy = normalizeAccountPoolStrategy(params.strategy);
      } catch {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid pool strategy."));
        return;
      }
    }

    let placement: PlacementStrategy | undefined;
    if ("placement" in params && params.placement !== undefined) {
      try {
        placement = normalizeAccountPoolPlacement(params.placement);
      } catch {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Invalid pool placement strategy (use 'spread', 'fill', 'reserve', 'soonest-refill', or null).",
          ),
        );
        return;
      }
    }

    let harnessSignInRefs: string[] | undefined;
    if ("harnessSignInRefs" in params && params.harnessSignInRefs !== undefined) {
      try {
        harnessSignInRefs = normalizeAccountPoolHarnessSignInRefs(params.harnessSignInRefs);
      } catch (err) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, err instanceof Error ? err.message : String(err)),
        );
        return;
      }
    }

    let allowedHarnesses: PoolHarnessId[] | undefined;
    if ("allowedHarnesses" in params && params.allowedHarnesses !== undefined) {
      try {
        allowedHarnesses = normalizeAccountPoolAllowedHarnesses(params.allowedHarnesses);
      } catch (err) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, err instanceof Error ? err.message : String(err)),
        );
        return;
      }
    }

    const pool = writeAccountPool({
      id,
      name,
      isDefault: false,
      accountOrder,
      ...(disabledKinds ? { disabledKinds } : {}),
      strategy,
      ...(placement ? { placement } : {}),
      ...(harnessSignInRefs !== undefined ? { harnessSignInRefs } : {}),
      ...(allowedHarnesses ? { allowedHarnesses } : {}),
    });
    finishOperatorPoolsWrite(store);
    const storedEntry = readAccountPoolWithRevision(pool.id);
    const now = Date.now();
    const row = buildPoolListRow({
      pool: storedEntry?.pool ?? pool,
      revision: storedEntry?.revision ?? null,
      store,
      apiKeyCounts: safeCountLiveApiKeysByPool(now),
      now,
    });
    log.info(
      `evt=pool-created id=${pool.id} accounts=${pool.accountOrder.length} signInRefs=${pool.harnessSignInRefs?.length ?? 0} allowedHarnesses=${pool.allowedHarnesses ? pool.allowedHarnesses.join(",") : "all"} strategy=${pool.strategy.kind} placement=${pool.placement ?? "inherit"} order=${formatPoolLogOrder(pool.accountOrder)} ${poolClientActor(client)}`,
    );
    respond(true, { pool: row }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const updatePool: GatewayRequestHandler = ({ params, respond, client }) => {
  if (!requireOwnerForPoolWrite(client, respond)) {
    return;
  }
  let id: string;
  try {
    id = normalizeAccountPoolId(params.id);
  } catch {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.update requires a valid pool id."));
    return;
  }

  const hasExpectedRevision = "expectedRevision" in params && params.expectedRevision !== undefined;
  let expectedRevision: string | null | undefined;
  if (hasExpectedRevision) {
    if (params.expectedRevision === null) {
      expectedRevision = null;
    } else if (typeof params.expectedRevision === "string" && params.expectedRevision.trim().length > 0) {
      expectedRevision = params.expectedRevision.trim();
    } else {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "expectedRevision must be a non-empty string."));
      return;
    }
  }

  try {
    const store = safeReadAuthStore();
    if (id === DEFAULT_ACCOUNT_POOL_ID) {
      if (hasExpectedRevision && !readAccountPool(DEFAULT_ACCOUNT_POOL_ID)) {
        const defaultFallback = isRoutingStorePoolsLost() ? emptyDefaultFailClosedPool() : synthesizeDefaultPool(store);
        const fallbackRevision = computeAccountPoolRevision(defaultFallback);
        const check = matchesAccountPoolExpected(
          { pool: defaultFallback, revision: fallbackRevision },
          { kind: "revision", revision: expectedRevision ?? null },
        );
        if (!check.ok) {
          refusePoolConflict(respond, {
            poolId: DEFAULT_ACCOUNT_POOL_ID,
            reason: check.reason,
            currentPool: defaultFallback,
            currentRevision: fallbackRevision,
            store,
          });
          return;
        }
      }
      ensureDefaultPoolSeeded(store);
    }
    const existingEntry = readAccountPoolWithRevision(id);
    const existing = existingEntry?.pool;
    if (!existing) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${id}" does not exist.`));
      return;
    }

    let name = existing.name;
    if (params.name !== undefined) {
      const trimmed = typeof params.name === "string" ? params.name.trim() : "";
      if (!trimmed || trimmed.length > 120) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Pool name must be a non-empty string up to 120 characters."),
        );
        return;
      }
      name = trimmed;
    }

    let accountOrder = filterOutMachineProfiles(existing.accountOrder, store);
    if (params.accountOrder !== undefined) {
      if (!Array.isArray(params.accountOrder)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "accountOrder must be an array of profile IDs."),
        );
        return;
      }
      accountOrder = filterOutMachineProfiles(normalizeAccountPoolOrder(params.accountOrder), store);
    }

    let disabledKinds = existing.disabledKinds;
    if ("disabledKinds" in params && params.disabledKinds !== undefined) {
      disabledKinds =
        params.disabledKinds === null ? undefined : normalizeAccountPoolDisabledKinds(params.disabledKinds);
    }

    let strategy = existing.strategy;
    if (params.strategy !== undefined) {
      try {
        strategy = normalizeAccountPoolStrategy(params.strategy);
      } catch {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid pool strategy."));
        return;
      }
    }

    let placement = existing.placement;
    if ("placement" in params && params.placement !== undefined) {
      try {
        placement = normalizeAccountPoolPlacement(params.placement);
      } catch {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Invalid pool placement strategy (use 'spread', 'fill', 'reserve', 'soonest-refill', or null).",
          ),
        );
        return;
      }
    }

    const hasHarnessSignInRefs = "harnessSignInRefs" in params && params.harnessSignInRefs !== undefined;
    const hasAllowedHarnesses = "allowedHarnesses" in params && params.allowedHarnesses !== undefined;

    const orphans = orphansOfPoolChange(new Map([[existing.id, accountOrder]]));
    if (orphans.length > 0) {
      if (hasExpectedRevision) {
        const currentRevision = existingEntry.revision;
        const check = matchesAccountPoolExpected(
          { pool: existing, revision: currentRevision },
          { kind: "revision", revision: expectedRevision ?? null },
        );
        if (!check.ok) {
          refusePoolConflict(respond, {
            poolId: existing.id,
            reason: check.reason,
            currentPool: existing,
            currentRevision,
            store,
          });
          return;
        }
      }
      refuseOrphans(respond, orphans);
      return;
    }

    // Omit `harnessSignInRefs` / `allowedHarnesses` when not provided so `writeAccountPool` leaves stored columns
    // byte-for-byte untouched. When provided, pass straight through so `writeAccountPool`'s keep-if-equal rule runs
    // before strict validation (allowing re-saves as shown when a stored ref's provider is currently unloaded).
    let pool: AccountPool;
    try {
      pool = writeAccountPool(
        {
          id: existing.id,
          name,
          isDefault: existing.isDefault,
          accountOrder,
          ...(disabledKinds ? { disabledKinds } : {}),
          strategy,
          ...(placement ? { placement } : {}),
          ...(hasHarnessSignInRefs ? { harnessSignInRefs: params.harnessSignInRefs as string[] | null } : {}),
          ...(hasAllowedHarnesses ? { allowedHarnesses: params.allowedHarnesses as PoolHarnessId[] | null } : {}),
        },
        {
          ...(hasExpectedRevision ? { expected: { kind: "revision", revision: expectedRevision ?? null } } : {}),
          repair: true,
        },
      );
    } catch (writeErr) {
      if (writeErr instanceof AccountPoolConflictError) {
        refusePoolConflict(respond, {
          poolId: writeErr.poolId,
          reason: writeErr.reason,
          currentPool: writeErr.currentPool,
          currentRevision: writeErr.currentRevision,
          store,
        });
        return;
      }
      if (writeErr instanceof AccountPoolMissingError) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, writeErr.message));
        return;
      }
      if (
        writeErr instanceof Error &&
        (writeErr.message.startsWith("invalid_account_pool_") || writeErr.message === "account_pool_name_required")
      ) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, writeErr.message));
        return;
      }
      throw writeErr;
    }
    finishOperatorPoolsWrite(store);
    const storedEntry = readAccountPoolWithRevision(pool.id);
    const now = Date.now();
    const row = buildPoolListRow({
      pool: storedEntry?.pool ?? pool,
      revision: storedEntry?.revision ?? null,
      store,
      apiKeyCounts: safeCountLiveApiKeysByPool(now),
      now,
    });
    log.info(
      `evt=pool-updated id=${pool.id} accounts=${pool.accountOrder.length} signInRefs=${pool.harnessSignInRefs?.length ?? 0} allowedHarnesses=${pool.allowedHarnesses ? pool.allowedHarnesses.join(",") : "all"} strategy=${pool.strategy.kind} placement=${pool.placement ?? "inherit"} before=${formatPoolLogOrder(existing.accountOrder)} after=${formatPoolLogOrder(pool.accountOrder)} ${poolClientActor(client)}`,
    );
    respond(true, { pool: row }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const deletePool: GatewayRequestHandler = ({ params, respond, client }) => {
  if (!requireOwnerForPoolWrite(client, respond)) {
    return;
  }
  if ("moveOrphansTo" in params && params.moveOrphansTo !== undefined) {
    respond(
      false,
      { ok: false, code: "invalid_params", message: POOL_DELETE_MOVE_ORPHANS_REMOVED },
      { code: "invalid_params", message: POOL_DELETE_MOVE_ORPHANS_REMOVED },
    );
    return;
  }
  let id: string;
  try {
    id = normalizeAccountPoolId(params.id);
  } catch {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.delete requires a valid pool id."));
    return;
  }
  if (id === DEFAULT_ACCOUNT_POOL_ID) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Default Pool cannot be deleted."));
    return;
  }

  try {
    const existing = readAccountPool(id);
    if (!existing) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${id}" does not exist.`));
      return;
    }
    let users: ReturnType<typeof listAccountPoolUsers>;
    try {
      users = listAccountPoolUsers(id);
    } catch (usersErr) {
      log.warn(`evt=pool-delete-users-check-failed id=${id} error=${String(usersErr)}`);
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, formatPoolUsersUnreadableMessage(existing.name, usersErr)),
      );
      return;
    }
    if (users.length > 0) {
      const refusal = buildPoolInUseRefusal({
        poolId: existing.id,
        poolName: existing.name,
        users,
        redactForSoftwareCaller: isPlatformCallerClient(client),
      });
      respond(false, refusal, {
        code: POOL_IN_USE,
        message: refusal.message,
        details: {
          poolId: refusal.poolId,
          poolName: refusal.poolName,
          users: refusal.users,
        },
      });
      return;
    }
    clearAccountAddTargetForPool(id);
    const deleted = deleteAccountPool(id);
    if (!deleted) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${id}" does not exist.`));
      return;
    }
    finishOperatorPoolsWrite();
    log.info(`evt=pool-deleted id=${id} ${poolClientActor(client)}`);
    respond(true, { ok: true }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const assignProjectPool: GatewayRequestHandler = ({ params, respond, client }) => {
  if (!requireOwnerForPoolWrite(client, respond)) {
    return;
  }
  const result = assignProjectAccountPools({
    projectId: params.projectId,
    ...("allowedPools" in params ? { allowedPools: params.allowedPools } : {}),
    ...("defaultPoolId" in params ? { defaultPoolId: params.defaultPoolId } : {}),
  });
  if (!result.ok) {
    respond(
      false,
      undefined,
      errorShape(
        result.code === "invalid_request" ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
        result.message,
      ),
    );
    return;
  }
  log.info(
    `evt=pool-assigned-project project=${result.projectId} defaultPool=${result.defaultPoolId ?? "-"} allowed=${Array.isArray(result.allowedPools) ? result.allowedPools.join(",") : "-"}`,
  );
  emitRouteEvent({ type: "route.table_updated" });
  respond(true, { ok: true }, undefined);
};

const assignAgentPool: GatewayRequestHandler = ({ params, respond, client }) => {
  if (!requireOwnerForPoolWrite(client, respond)) {
    return;
  }
  const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
  if (!agentId) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.assignAgent requires agentId."));
    return;
  }

  try {
    if (params.poolId === null || params.poolId === "") {
      clearAgentPool(agentId);
      finishOperatorPoolsWrite();
      log.info(`evt=pool-assigned-agent agent=${agentId} pool=cleared`);
      emitRouteEvent({ type: "route.table_updated" });
      respond(true, { ok: true }, undefined);
      return;
    }
    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "pools.assignAgent requires a valid poolId or null."),
      );
      return;
    }
    if (!poolExists(poolId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${poolId}" does not exist.`));
      return;
    }
    writeAgentPool(agentId, poolId);
    finishOperatorPoolsWrite();
    log.info(`evt=pool-assigned-agent agent=${agentId} pool=${poolId}`);
    emitRouteEvent({ type: "route.table_updated" });
    respond(true, { ok: true }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const removeAccountFromPool: GatewayRequestHandler = ({ params, respond, client }) => {
  if (!requireOwnerForPoolWrite(client, respond)) {
    return;
  }
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  let poolIds: string[];
  try {
    poolIds = [
      normalizeAccountPoolId(params.poolId),
      ...(Array.isArray(params.alsoFromPoolIds) ? params.alsoFromPoolIds.map((p) => normalizeAccountPoolId(p)) : []),
    ];
  } catch {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.removeAccount needs valid pool ids."));
    return;
  }
  if (!profileId) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.removeAccount needs a profileId."));
    return;
  }
  try {
    const pools = listAccountPools();
    const next = new Map<string, readonly string[]>();
    for (const pool of pools) {
      if (poolIds.includes(pool.id) && pool.accountOrder.includes(profileId)) {
        next.set(
          pool.id,
          pool.accountOrder.filter((id) => id !== profileId),
        );
      }
    }
    if (next.size === 0) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${profileId} is not in those pools.`));
      return;
    }
    const orphans = orphansOfPoolChange(next).filter((o) => o.id === profileId);
    if (orphans.length > 0) {
      refuseOrphans(respond, orphans);
      return;
    }
    const removedFrom = removeProfileFromNamedAccountPools(profileId, [...next.keys()]);
    log.info(`evt=pool-account-removed profile=${profileId} from=${removedFrom.join(",")}`);
    respond(true, { removedFrom }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

/** Resolve an Add-dialog cardId (including extension-declared `connectCards[]`) to its stored provider id. */
function resolveAddTargetProviderId(rawProviderId: string): string | undefined {
  const trimmed = rawProviderId.trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  try {
    for (const plugin of resolveAvailableProviders({ config: loadConfig() })) {
      for (const card of plugin.connectCards ?? []) {
        if (card.cardId.trim().toLowerCase() === trimmed) {
          return normalizeAddTargetProviderId(card.provider ?? plugin.id);
        }
      }
    }
  } catch {
    // Fall back to static normalization when plugin manifests are unavailable (e.g. isolated unit tests).
  }
  return normalizeAddTargetProviderId(trimmed);
}

/** The pool the next new account joins: set when a connect starts in the Add dialog (see `pool-membership.ts`). */
const setAddTarget: GatewayRequestHandler = ({ params, respond, client }) => {
  if (!requireOwnerForPoolWrite(client, respond)) {
    return;
  }
  try {
    if (params.poolId === null) {
      writeAccountAddTarget(null);
      respond(true, { target: null }, undefined);
      return;
    }
    const poolId = normalizeAccountPoolId(params.poolId);
    if (poolId !== DEFAULT_ACCOUNT_POOL_ID && !readAccountPool(poolId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${poolId}" does not exist.`));
      return;
    }
    // Place any account already waiting in no pool first, so only the account this connect brings takes the target.
    // Record any accounts that remain unpooled (e.g. unrouted router copies on multi-pool installs) in `excludeIds`
    // so they cannot steal this target before the new connect lands (T-1215).
    reconcileAccountPoolMembership();
    const alreadyUnpooledIds = listUnpooledProfileIds(listAccountPools(), safeReadAuthStore());
    const rawProviderId = typeof params.providerId === "string" ? params.providerId.trim() : "";
    const providerId = rawProviderId ? resolveAddTargetProviderId(rawProviderId) : undefined;
    const target = writeAccountAddTarget(
      poolId,
      Date.now(),
      providerId,
      alreadyUnpooledIds.length > 0 ? { excludeIds: alreadyUnpooledIds } : undefined,
    );
    respond(true, { target: target ?? null }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
  }
};

export const poolsHandlers: GatewayRequestHandlers = {
  "pools.list": listPools,
  "pools.create": createPool,
  "pools.update": updatePool,
  "pools.delete": deletePool,
  "pools.assignProject": assignProjectPool,
  "pools.assignAgent": assignAgentPool,
  "pools.removeAccount": removeAccountFromPool,
  "pools.setAddTarget": setAddTarget,
};
