/**
 * Unified Account Pool actions for the `routing` tool (`routing.ts`):
 * - `pools`: list all account pools (`pools.list`) plus the calling session's active pool and project's default/allowed pools.
 * - `assign_pool`: assign a pool to this chat/task (`scope: "session"`, default), an agent (`scope: "agent"`),
 *   or a project (`scope: "project"`).
 *   Enforces the cross-payer confirm guard (`active-pool.ts` `checkCrossPayerPoolAccess`):
 *   - Session scope: the project's allowed pools (`allowedPools`; with no list, its `defaultPoolId` alone; with
 *     neither, `"default"` alone) apply immediately; any other pool raises a `pool-assign` confirmation card
 *     naming the pool, who pays, and whether approval covers this task and its children.
 *   - Agent and project scopes: always raise a `pool-assign` confirmation card (gated on operator turns
 *     via `askForAccess` / `operatorDeviceTurn`), applying through the shared store writers on approval.
 * - `check_pool_capability`: check whether the active pool can serve a `(kind, modelRef)` via `evaluateAvailability`,
 *   returning the exact verdict reason and a concrete alternative pool (with payer) when unavailable.
 * - `set_pool_placement`: a pool's account placement. Every turn, the operator's own chat included, raises a
 *   `pool-assign` card (`targetKind: "placement"`), and only the operator's yes writes it.
 * - `set_placement_stop`: the install's placement stop (`auth.placement.stopPercentLeft`, D-1217), the operator's to
 *   set: every turn, the operator's own chat included, raises a `pool-assign` card (`targetKind: "placement-stop"`),
 *   as `harness_pools` does for the quota hold, and only the operator's yes writes it.
 */

import { authProfileDisplayName, PROVIDER_ACCOUNT_NAME_MAX_LENGTH } from "../../canon/account-name.js";
import { explanationWithoutAccountName } from "../../canon/availability-verdict.js";
import { harnessDisplayName, ownSignInHarnessOfProvider } from "../../canon/harnesses/index.js";
import {
  MACHINE_SIGN_IN_METADATA,
  machineSignInHarnessOfProvider,
  parseMachineSignInRef,
} from "../../canon/machine-sign-in.js";
import {
  PLACEMENT_STOP_POOL_ID,
  PLACEMENT_STOP_TARGET_ID,
  type PoolAssignAddedSignInSummary,
  describePlacementStopChange,
  describePoolAssignChangeAsked,
} from "../../canon/permission-requests-pool-assign.js";
import {
  DEFAULT_PLACEMENT_STOP_PERCENT_LEFT,
  MAX_PLACEMENT_STOP_PERCENT_LEFT,
  normalizePlacementStopPercentLeft,
} from "../../canon/placement-stop.js";
import { isRoutingKind, ROUTING_KINDS, type RoutingKind } from "../../canon/routing-kinds.js";
import { loadConfig } from "../../config/config.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { countLiveApiKeysByPool } from "../../gateway/api-keys-store.js";
import type { MachineQuotaSnapshot } from "../../gateway/harness-pool/machine-quota-store.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listMachineViews, type MachineView } from "../../machines/service.js";
import { listMachines } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  getProject,
  getSessionProjectId,
  listProjectIdsForEntities,
  listProjects,
  resolveProjectIdByIdOrName,
} from "../../projects/store.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { type AgentHarnessRow, listAgentHarnesses } from "../agent-harness/store.js";
import { resolveMachineSignInRef } from "../auth-profiles/machine-sign-in-credential.js";
import { PLACEMENT_STRATEGIES, type PlacementStrategy } from "../auth-profiles/placer.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import { ownSignInEmailWords } from "../harnesses/machine-sign-in-account.js";
import { resolveMachineSignInProjectIds } from "../harnesses/machine-sign-in-usage.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import {
  type ActivePoolResolutionDeps,
  checkCrossPayerPoolAccess,
  describePoolPayer,
  effectiveAllowedPoolsForProject,
  emptyDefaultFailClosedPool,
  evaluatePoolCapabilityWithAlternative,
  resolveActivePoolForContext,
} from "../routing/active-pool.js";
import { resolveAgentUnassignFallback } from "../routing/agent-unassign-fallback.js";
import {
  type AccountLeftUnpooled,
  formatPoolAccountsUnreadableMessage,
  listAccountsLeftUnpooled,
} from "../routing/pool-accounts-left.js";
import { isRoutingStoreAvailable, isRoutingStorePoolsLost } from "../routing/pool-fence-seen.js";
import {
  filterOutMachineProfiles,
  generateUniquePoolId,
  nextAutoPoolName,
  synthesizeDefaultPoolFromAuthStore,
} from "../routing/pool-operator-write.js";
import { poolListCardFacts } from "../routing/pool-order-billing.js";
import {
  type AccountPoolUser,
  buildPoolInUseRefusal,
  formatPoolUsersUnreadableMessage,
  listAccountPoolUsers,
  POOL_CHECK_FAILED,
} from "../routing/pool-users.js";
import {
  type AccountPool,
  type AccountPoolStrategy,
  type AccountPoolWithRevision,
  computeAccountPoolRevision,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  listAccountPoolOrdersStrict,
  listAccountPools,
  listAgentPools,
  normalizeAccountPoolAllowedHarnesses,
  normalizeAccountPoolDisabledKinds,
  normalizeAccountPoolHarnessSignInRefs,
  normalizeAccountPoolId,
  normalizeAccountPoolOrder,
  normalizeAccountPoolPlacement,
  normalizeAccountPoolStrategy,
  POOL_HARNESS_IDS,
  type PoolAllowedHarnessesPolicy,
  type PoolHarnessId,
  readAccountPool,
  readAccountPoolWithRevision,
  readAgentPoolStrict,
  resolvePoolAllowedHarnessesPolicy,
} from "../routing/pools-store.js";
import { formatProjectPoolMissingMessage, projectPoolIdAfter } from "../routing/project-pool-assign.js";
import { keylessProviderServesChat, resolveProviderConnectivity } from "../routing/router.js";
import { payingPoolIdOf } from "../routing/session-pool-rule.js";
import { openRoutingStoreHandle } from "../routing/store.js";
import { isHeldRunOwnerTurn } from "../turn-origin.js";
import { askForAccess, type AskForAccessResult } from "./permission-request-tool.js";
import {
  describeOperatorDeviceDenial,
  type OperatorDeviceTurn,
  resolveOperatorDeviceDenial,
  resolveSessionOperatorDeviceDenial,
} from "./policy/operator-devices.js";
import { billingWords } from "./routing-row-words.js";

const log = createSubsystemLogger("routing/pools");

/** The most sign-in labels a card takes (`permission-requests-pool-assign.ts`). */
const MAX_SIGN_IN_LABELS = 50;

export const ROUTING_POOL_ACTIONS = [
  "pools",
  "project_resources",
  "create_pool",
  "update_pool",
  "delete_pool",
  "assign_pool",
  "check_pool_capability",
  "set_pool_placement",
  "set_placement_stop",
  "set_pool_harness_sign_ins",
  "set_pool_allowed_harnesses",
] as const;
export type RoutingPoolAction = (typeof ROUTING_POOL_ACTIONS)[number];

export function isRoutingPoolAction(value: unknown): value is RoutingPoolAction {
  return typeof value === "string" && (ROUTING_POOL_ACTIONS as readonly string[]).includes(value);
}

export type RoutingPoolProjectSummary = {
  id: string;
  name?: string;
  allowedPools?: readonly string[];
  /** The stored allowed pools cannot be read (`Project.allowedPoolsUnreadable`). */
  allowedPoolsUnreadable?: true;
  defaultPoolId?: string;
};

export type ProjectLookupResult =
  | { status: "found"; project: RoutingPoolProjectSummary }
  | { status: "ambiguous" }
  | { status: "not_found" };

export type RoutingPoolToolDeps = {
  sessionKey?: string;
  agentId?: string;
  runId?: string;
  senderIsOwner?: boolean;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** The caller's exec runs in a sandbox. */
  sandboxed?: boolean;
  rpc?: <T>(method: string, params: Record<string, unknown>) => Promise<T>;
  askAccess?: typeof askForAccess;
  readPool?: (poolId: string) => AccountPool | undefined;
  readPoolWithRevision?: (poolId: string) => AccountPoolWithRevision | undefined;
  listAgentPools?: () => Record<string, string>;
  countLiveApiKeysByPool?: (nowMs?: number) => Map<string, number>;
  readProjectDefaultPool?: (projectId: string) => string | undefined;
  readSessionProject?: (sessionKey: string) => RoutingPoolProjectSummary | null;
  readProjectByIdOrName?: (projectRef: string) => RoutingPoolProjectSummary | null | ProjectLookupResult;
  readSessionEntry?: (sessionKey: string) => { poolId?: string; poolAssignedBy?: SessionPoolAssignedBy } | undefined;
  readAuthStore?: () => AuthProfileStore | null;
  listPools?: () => AccountPool[];
  listProjects?: () => RoutingPoolProjectSummary[];
  listMachines?: () => MachineRecord[];
  listMachineViews?: () => MachineView[];
  listAgentHarnesses?: () => Array<Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome">>;
  listProjectIdsForAgents?: (agentIds: readonly string[]) => Map<string, string[]>;
};

/**
 * A pool's sign-ins for a caller that does not see paired computer locations: keeps each sign-in's provider and
 * status while omitting raw sign-in references, profile ids, computer ids, and home folders.
 */
function withoutSignInComputers<T extends object>(pool: T): T {
  const { harnessSignInRefs: _refs, harnessSignInRefsError: _refsError, ...rest } = pool as Record<string, unknown>;
  const signIns = rest.harnessSignIns;
  if (!Array.isArray(signIns)) {
    return rest as T;
  }
  const harnessSignIns = (signIns as Array<Record<string, unknown>>).map(
    ({ profileId: _profileId, nodeId: _nodeId, home: _home, ...signIn }) => signIn,
  );
  return { ...rest, harnessSignIns } as T;
}

export type ResourceAvailabilityStatus = "available" | "excluded" | "busy" | "offline" | "unavailable" | "unknown";

/**
 * Outside-turn gate for routing harness and pool writes: checks full inside-turn origin when the turn carries
 * `operatorDeviceTurn` or `runId`, and still enforces session-level refusals (hosted, sandboxed, harness, shared)
 * when called without a run context.
 */
export function resolveRoutingWriteDenial(params: {
  sessionKey?: string;
  agentId?: string;
  runId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
}) {
  const sessionKey = params.sessionKey?.trim() || undefined;
  const agentId = params.agentId?.trim() || undefined;
  const runId = params.runId?.trim() || params.operatorDeviceTurn?.runId?.trim() || undefined;
  if (params.operatorDeviceTurn !== undefined || runId !== undefined) {
    return resolveOperatorDeviceDenial({
      ...params.operatorDeviceTurn,
      ...(sessionKey && !params.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(agentId && !params.operatorDeviceTurn?.agentId ? { agentId } : {}),
      ...(runId && !params.operatorDeviceTurn?.runId ? { runId } : {}),
      turnAct: true,
    });
  }
  return resolveSessionOperatorDeviceDenial({ sessionKey, agentId });
}

function classifyEligibleHarnessStatus(entry: { eligible: boolean; code?: string }): ResourceAvailabilityStatus {
  if (entry.eligible) {
    return "available";
  }
  switch (entry.code) {
    case "pool_harness_not_allowed":
    case "acp_disabled":
    case "acp_harness_not_allowed":
    case "ordinary_agent_not_local":
    case "ordinary_agent_harness_unsupported":
    case "ordinary_agent_no_gateway_shell":
    case "ordinary_agent_folder_outside_workspace":
    case "harness_folder_reach_unsupported":
    case "harness_read_only_unsupported":
    case "harness_sidekick_session_isolation_unsupported":
    case "agent_model_not_allowed":
    case "harness_model_wire_unsupported":
    case "pool_sign_in_agent_use_off":
      return "excluded";
    case "machine_offline":
      return "offline";
    case "pool_unreadable":
    case "pool_allowed_harnesses_unreadable":
    case "pool_sign_in_refs_unreadable":
    case "harness_settings_unreadable":
      return "unknown";
    default:
      return "unavailable";
  }
}

function classifySignInAvailability(params: {
  probeStatus?: string;
  signedIn?: boolean;
  storeStatus?: string;
  available?: boolean;
  quotaHeld?: boolean;
}): ResourceAvailabilityStatus {
  if (params.probeStatus === "offline") {
    return "offline";
  }
  if (params.quotaHeld === true) {
    return "busy";
  }
  if (params.probeStatus === "not_checked" || params.probeStatus === "error") {
    return "unknown";
  }
  if (params.probeStatus === "not_installed") {
    return "unavailable";
  }
  if (params.signedIn === true || params.available === true || params.storeStatus === "signed-in") {
    return "available";
  }
  if (
    params.signedIn === false ||
    params.storeStatus === "expired" ||
    params.storeStatus === "needs-verifying" ||
    params.storeStatus === "unavailable"
  ) {
    return "unavailable";
  }
  return "unknown";
}

function sanitizePoolRowForRedactedCaller(pool: Record<string, unknown>): Record<string, unknown> {
  const rawSignIns = Array.isArray(pool.harnessSignIns)
    ? (pool.harnessSignIns as Array<{ available?: boolean }>)
    : undefined;
  const {
    accountOrder: _accountOrder,
    harnessSignInRefs: _refs,
    harnessSignIns: _signIns,
    harnessSignInRefsError: rawSignInErr,
    strategy: rawStrategy,
    ...rest
  } = pool;
  const sanitizedStrategy =
    rawStrategy && typeof rawStrategy === "object" && !Array.isArray(rawStrategy) && "models" in rawStrategy
      ? (() => {
          const { models: _models, ...safeStrategy } = rawStrategy as Record<string, unknown>;
          return safeStrategy;
        })()
      : rawStrategy;
  const count =
    typeof pool.harnessSignInCount === "number"
      ? pool.harnessSignInCount
      : rawSignIns
        ? rawSignIns.length
        : Array.isArray(pool.harnessSignInRefs)
          ? pool.harnessSignInRefs.length
          : 0;
  const availableCount = rawSignIns ? rawSignIns.filter((entry) => entry.available === true).length : 0;
  const status =
    typeof pool.harnessSignInStatus === "string"
      ? pool.harnessSignInStatus
      : rawSignInErr
        ? "invalid"
        : count === 0
          ? "none"
          : availableCount === count
            ? "available"
            : availableCount > 0
              ? "partial"
              : "unavailable";
  return {
    ...rest,
    ...(sanitizedStrategy !== undefined ? { strategy: sanitizedStrategy } : {}),
    harnessSignInCount: count,
    harnessSignInStatus: status,
  };
}

function sanitizeSingleLineDisplay(raw: string | undefined, max: number): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > max ? cleaned.slice(0, max).trim() || undefined : cleaned;
}

function defaultReadAuthStore(): AuthProfileStore | null {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

function safeList<T>(fn: () => T[]): T[] {
  try {
    return fn();
  } catch {
    return [];
  }
}

function projectIdsServedByPool(poolId: string, projects: readonly RoutingPoolProjectSummary[]): Set<string> {
  const normalizedPoolId = poolId.trim().toLowerCase();
  const served = new Set<string>();
  for (const project of projects) {
    if (effectiveAllowedPoolsForProject(project).includes(normalizedPoolId)) {
      served.add(project.id);
    }
  }
  return served;
}

function resolveSignInDisplayFacts(params: {
  ref: string;
  cred: MachineSignInCredential;
  targetPoolId: string;
  allPools: readonly AccountPool[];
  projects: readonly RoutingPoolProjectSummary[];
  servedProjectIds: ReadonlySet<string>;
  poolServesNoProject: boolean;
  machinesByNodeId: ReadonlyMap<string, MachineRecord>;
  machinesByName: ReadonlyMap<string, MachineRecord>;
  agentHarnesses: readonly Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome">[];
  listProjectIdsForAgents?: (agentIds: readonly string[]) => Map<string, string[]>;
}): PoolAssignAddedSignInSummary {
  const parsed = parseMachineSignInRef(params.ref, { requireRegisteredProvider: false });
  const provider = params.cred.provider;
  const nodeId = params.cred.nodeId || parsed?.nodeId || "";
  const home = params.cred.home ?? parsed?.home;
  const harnessId = ownSignInHarnessOfProvider(provider) ?? machineSignInHarnessOfProvider(provider);
  const harnessName = sanitizeSingleLineDisplay(harnessId ? harnessDisplayName(harnessId) : provider, 64) ?? "Harness";

  const machine = params.machinesByNodeId.get(nodeId);
  const computerName =
    sanitizeSingleLineDisplay(
      machine?.name ?? params.cred.metadata?.[MACHINE_SIGN_IN_METADATA.computerName] ?? nodeId,
      80,
    ) ?? nodeId;

  const displayName = sanitizeSingleLineDisplay(authProfileDisplayName(params.cred), PROVIDER_ACCOUNT_NAME_MAX_LENGTH);
  const account = sanitizeSingleLineDisplay(ownSignInEmailWords(params.cred), 120);

  const otherPools = params.allPools
    .filter((pool) => pool.id !== params.targetPoolId && pool.harnessSignInRefs?.includes(params.ref))
    .map((pool) => sanitizeSingleLineDisplay(`${pool.name} (paid by ${describePoolPayer(pool)})`, 200))
    .filter((entry): entry is string => Boolean(entry));

  const projectNameById = new Map<string, string>();
  projectNameById.set(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME);
  for (const project of params.projects) {
    if (project.name?.trim()) {
      projectNameById.set(project.id, project.name.trim());
    }
  }

  const usedProjectIds = harnessId
    ? resolveMachineSignInProjectIds(
        { harness: harnessId, nodeId, ...(home ? { home } : {}) },
        {
          agents: () => [...params.agentHarnesses],
          readMachine: (name) => params.machinesByName.get(name.trim().toLowerCase()),
          listProjectIdsForAgents:
            params.listProjectIdsForAgents ?? ((agentIds) => listProjectIdsForEntities("agent", agentIds)),
        },
      )
    : [];

  const usedByProjects = usedProjectIds
    .map((id) => sanitizeSingleLineDisplay(projectNameById.get(id) ?? id, 120))
    .filter((name): name is string => Boolean(name));

  const otherProjectsWarning = params.poolServesNoProject
    ? []
    : usedProjectIds
        .filter((id) => !params.servedProjectIds.has(id))
        .map((id) => sanitizeSingleLineDisplay(projectNameById.get(id) ?? id, 120))
        .filter((name): name is string => Boolean(name));

  return {
    profileId: params.ref,
    ...(displayName ? { displayName } : {}),
    harnessName,
    computerName,
    ...(home ? { home } : {}),
    ...(account ? { account } : {}),
    ...(otherPools.length > 0 ? { otherPools } : {}),
    ...(usedByProjects.length > 0 ? { usedByProjects } : {}),
    ...(otherProjectsWarning.length > 0 ? { otherProjectsWarning } : {}),
  };
}

function resolveRemovedSignInLabel(
  ref: string,
  authStore: AuthProfileStore | null,
  machinesByNodeId: ReadonlyMap<string, MachineRecord>,
): string | undefined {
  const parsed = parseMachineSignInRef(ref, { requireRegisteredProvider: false });
  if (!parsed) {
    return undefined;
  }
  const cred = resolveMachineSignInRef(ref, authStore);
  const harnessId = ownSignInHarnessOfProvider(parsed.provider) ?? machineSignInHarnessOfProvider(parsed.provider);
  const harnessName = harnessId ? harnessDisplayName(harnessId) : parsed.provider;
  const computerName =
    machinesByNodeId.get(parsed.nodeId)?.name ??
    cred?.metadata?.[MACHINE_SIGN_IN_METADATA.computerName] ??
    parsed.nodeId;
  const homeWords = parsed.home ? `home ${parsed.home}` : "default home";
  const displayName = sanitizeSingleLineDisplay(authProfileDisplayName(cred), PROVIDER_ACCOUNT_NAME_MAX_LENGTH);
  const location = `${harnessName} on ${computerName}, ${homeWords}`;
  return sanitizeSingleLineDisplay(displayName ? `${displayName} (${location})` : location, 160);
}

/** Labels for the sign-ins that go with a deleted pool, as many as a card carries; the rest show their id. */
function labelsOfRemovedSignIns(
  refs: readonly string[],
  deps: RoutingPoolToolDeps,
): Record<string, string> | undefined {
  if (refs.length === 0) {
    return undefined;
  }
  const authStore = deps.readAuthStore ? deps.readAuthStore() : defaultReadAuthStore();
  const machinesByNodeId = new Map<string, MachineRecord>();
  for (const machine of safeList(deps.listMachines ?? listMachines)) {
    if (machine.kind === "sidekick") {
      machinesByNodeId.set(machine.nodeId, machine);
    }
  }
  const labels: Record<string, string> = {};
  for (const ref of refs.slice(0, MAX_SIGN_IN_LABELS)) {
    const label = resolveRemovedSignInLabel(ref, authStore, machinesByNodeId);
    if (label) {
      labels[ref] = label;
    }
  }
  return Object.keys(labels).length > 0 ? labels : undefined;
}

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string, extra?: Record<string, unknown>) {
  return { status: "error", error: code, message, ...extra };
}

function defaultRpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return withLoopbackGateway((client) => client.request<T>(method, params));
}

function defaultReadSessionProject(sessionKey: string): RoutingPoolProjectSummary | null {
  try {
    const projectId = getSessionProjectId(sessionKey);
    if (!projectId) {
      return null;
    }
    return getProject(projectId);
  } catch {
    return null;
  }
}

export function lookupProjectByIdOrName(projectRef: string): ProjectLookupResult {
  return defaultReadProjectByIdOrName(projectRef);
}

/**
 * Whether using a previewed pool in this project (the chat's own when none is named) would ask the operator first:
 * the guard `assign_pool` applies. A preview judges the pool it is asked about, whoever may pick it.
 */
export function previewPoolNeedsOperator(params: {
  poolId: string;
  sessionKey?: string;
  project?: RoutingPoolProjectSummary;
}): boolean {
  const project = params.project ?? (params.sessionKey ? defaultReadSessionProject(params.sessionKey) : null);
  const requestedPool = {
    id: params.poolId,
    name: params.poolId,
    isDefault: params.poolId === DEFAULT_ACCOUNT_POOL_ID,
  };
  return !checkCrossPayerPoolAccess({ requestedPool, project }).allowed;
}

function defaultReadProjectByIdOrName(projectRef: string): ProjectLookupResult {
  const trimmed = projectRef.trim();
  if (!trimmed) {
    return { status: "not_found" };
  }
  try {
    const direct = getProject(trimmed);
    if (direct) {
      return { status: "found", project: direct };
    }
    const resolvedId = resolveProjectIdByIdOrName(trimmed);
    const project = getProject(resolvedId);
    return project ? { status: "found", project } : { status: "not_found" };
  } catch (error) {
    if (error instanceof Error && error.message === "project_name_ambiguous") {
      return { status: "ambiguous" };
    }
    return { status: "not_found" };
  }
}

function normalizeProjectLookup(raw: RoutingPoolProjectSummary | null | ProjectLookupResult): ProjectLookupResult {
  if (!raw) {
    return { status: "not_found" };
  }
  if ("status" in raw) {
    return raw;
  }
  return { status: "found", project: raw };
}

function resolvePoolSummary(
  poolId: string,
  readPool: (poolId: string) => AccountPool | undefined,
): AccountPool | undefined {
  if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
    return (
      readPool(DEFAULT_ACCOUNT_POOL_ID) ?? {
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [],
        strategy: { kind: "inherit" },
      }
    );
  }
  return readPool(poolId);
}

function formatProjectPoolFields(project: RoutingPoolProjectSummary | null): Record<string, unknown> {
  if (!project) {
    return {};
  }
  const defaultPoolId = project.defaultPoolId ?? null;
  const allowedPools = project.allowedPools ? [...project.allowedPools] : null;
  return {
    projectId: project.id,
    projectName: project.name,
    projectDefaultPoolId: defaultPoolId,
    projectAllowedPools: allowedPools,
    ...(project.allowedPoolsUnreadable ? { projectAllowedPoolsUnreadable: true } : {}),
    project: {
      id: project.id,
      ...(project.name !== undefined ? { name: project.name } : {}),
      defaultPoolId,
      allowedPools,
    },
  };
}

/** Pool and payer words on a `placement-stop` card: it is about every pool, each account paid as it already is. */
const PLACEMENT_STOP_POOL_NAME = "Every account pool";
const PLACEMENT_STOP_PAYER = "each account's own payer, as now";

/**
 * `set_placement_stop`: how much is left on an account when it takes no new session, for the whole install. Every
 * turn raises a card, the operator's own chat included: an agent steered inside that chat could otherwise set it with
 * no yes, where `site_admin` and the config RPCs refuse it (`auth-profiles/placement-stop-guard.ts`). Only the
 * operator's Approve writes it (`applyPoolAssignRequest`).
 */
async function setPlacementStop(
  params: Record<string, unknown>,
  deps: RoutingPoolToolDeps,
  caller: { sessionKey: string; requesterAgentId: string },
): Promise<Record<string, unknown>> {
  const { sessionKey, requesterAgentId } = caller;
  const turn: OperatorDeviceTurn = {
    ...deps.operatorDeviceTurn,
    ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
    ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
    turnAct: true,
  };
  const denial = resolveOperatorDeviceDenial(turn);
  if (denial) {
    return err(
      "operator_only",
      `Refused: the placement stop can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
    );
  }
  if (!("stopPercentLeft" in params) || params.stopPercentLeft === undefined) {
    return err(
      "invalid_params",
      `set_placement_stop requires stopPercentLeft: a whole number from 0 to ${MAX_PLACEMENT_STOP_PERCENT_LEFT}, or null for the default (${DEFAULT_PLACEMENT_STOP_PERCENT_LEFT}).`,
    );
  }
  let stopPercentLeft: number | null;
  if (params.stopPercentLeft === null) {
    stopPercentLeft = null;
  } else {
    const parsed = normalizePlacementStopPercentLeft(params.stopPercentLeft);
    if (parsed === undefined) {
      return err(
        "invalid_params",
        `Invalid stopPercentLeft: use a whole number from 0 to ${MAX_PLACEMENT_STOP_PERCENT_LEFT}, or null for the default (${DEFAULT_PLACEMENT_STOP_PERCENT_LEFT}).`,
      );
    }
    stopPercentLeft = parsed;
  }
  const change = {
    kind: "pool-assign" as const,
    poolId: PLACEMENT_STOP_POOL_ID,
    poolName: PLACEMENT_STOP_POOL_NAME,
    payerSummary: PLACEMENT_STOP_PAYER,
    targetKind: "placement-stop" as const,
    targetId: PLACEMENT_STOP_TARGET_ID,
    coversChildren: true,
    stopPercentLeft,
  };

  const words = describePlacementStopChange(change);
  const reason =
    typeof params.reason === "string" && params.reason.trim()
      ? params.reason.trim()
      : `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
  const ask = deps.askAccess ?? askForAccess;
  const asked: AskForAccessResult = await ask({
    requesterId: requesterAgentId,
    change,
    reason,
    sessionKey: sessionKey || undefined,
    operatorDeviceTurn: turn,
  });
  if (!asked.ok) {
    return err("confirmation_refused", asked.message, { requiresConfirmation: true, stopPercentLeft });
  }
  return {
    status: "pending",
    requiresConfirmation: true,
    requestId: asked.requestId,
    question: asked.question,
    stopPercentLeft,
    message: asked.message,
    ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
  };
}

/**
 * The other pools each added account is already in, as the card names them. Throws when the pools can't be read, so a
 * card never leaves one out.
 */
function otherPoolsOfAccounts(
  added: readonly string[],
  targetPoolId: string,
  deps: RoutingPoolToolDeps,
): Record<string, string[]> | undefined {
  if (added.length === 0) {
    return undefined;
  }
  const others = (deps.listPools ?? listAccountPoolOrdersStrict)().filter((pool) => pool.id !== targetPoolId);
  const entries = added
    .map((id) => [id, others.filter((pool) => pool.accountOrder.includes(id)).map(describePoolPayer)] as const)
    .filter(([, pools]) => pools.length > 0);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** The work a pool change affects, for the card. Throws when a store can't be read, so a card never leaves some out. */
function collectAffectedWorkForPool(
  poolId: string,
  deps: RoutingPoolToolDeps,
): {
  affectedProjects: string[];
  affectedAgents: string[];
  boundApiKeyCount: number;
} {
  const affectedProjects = (deps.listProjects ?? listProjects)()
    .filter((proj) => proj.defaultPoolId === poolId || proj.allowedPools?.includes(poolId) === true)
    .map((proj) => sanitizeSingleLineDisplay(proj.name ?? proj.id, 120) ?? proj.id);
  if (!deps.listAgentPools && !openRoutingStoreHandle()) {
    throw new Error("routing store unavailable");
  }
  const affectedAgents = Object.entries((deps.listAgentPools ?? listAgentPools)())
    .filter(([, assignedPoolId]) => assignedPoolId === poolId)
    .map(([agentId]) => agentId);
  const boundApiKeyCount = (deps.countLiveApiKeysByPool ?? countLiveApiKeysByPool)(Date.now()).get(poolId) ?? 0;
  return { affectedProjects, affectedAgents, boundApiKeyCount };
}

export async function runRoutingPoolAction(
  action: RoutingPoolAction,
  params: Record<string, unknown>,
  deps: RoutingPoolToolDeps,
): Promise<Record<string, unknown>> {
  const rpc = deps.rpc ?? defaultRpc;
  const readPool = deps.readPool ?? readAccountPool;
  const readSessionProject = deps.readSessionProject ?? defaultReadSessionProject;
  const lookupProject = (ref: string): ProjectLookupResult =>
    deps.readProjectByIdOrName
      ? normalizeProjectLookup(deps.readProjectByIdOrName(ref))
      : defaultReadProjectByIdOrName(ref);
  const readSessionEntry =
    deps.readSessionEntry ??
    ((key: string) => {
      try {
        return loadSessionEntry(key).entry;
      } catch {
        return undefined;
      }
    });
  const sessionKey = deps.sessionKey?.trim() || "";
  const requesterAgentId = deps.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : "main");
  const callerSession = sessionKey ? readSessionEntry(sessionKey) : undefined;
  const sessionProject = sessionKey ? readSessionProject(sessionKey) : null;

  if (action === "pools") {
    const requestedProjectRef = typeof params.projectId === "string" ? params.projectId.trim() : "";
    let inspectedProject = sessionProject;
    if (requestedProjectRef) {
      const lookup = lookupProject(requestedProjectRef);
      if (lookup.status === "ambiguous") {
        return err(
          "ambiguous_project",
          `Project name "${requestedProjectRef}" is ambiguous; pass the project id instead.`,
        );
      }
      if (lookup.status === "not_found") {
        return err("not_found", `Project "${requestedProjectRef}" does not exist.`);
      }
      inspectedProject = lookup.project;
    }
    const allowedPools = effectiveAllowedPoolsForProject(inspectedProject ?? undefined);
    const payload = await rpc<{
      pools?: Array<
        AccountPool & {
          readyCount?: number;
          accountCount: number;
          allowedHarnessesPolicy?: PoolAllowedHarnessesPolicy;
        }
      >;
      defaultPoolId?: string;
    }>("pools.list", {});

    const normalizedPools = (payload.pools ?? []).map((pool) => {
      const allowedHarnessesPolicy = pool.allowedHarnessesPolicy ?? resolvePoolAllowedHarnessesPolicy(pool);
      const { allowedHarnesses: _rawAllowed, ...rest } = pool;
      return {
        ...rest,
        ...(allowedHarnessesPolicy.mode === "restricted"
          ? { allowedHarnesses: [...allowedHarnessesPolicy.harnesses] }
          : {}),
        allowedHarnessesPolicy,
      };
    });

    const inspectingDifferentProject = Boolean(requestedProjectRef) && inspectedProject?.id !== sessionProject?.id;
    const readProjectDefaultPoolForResources =
      deps.readProjectDefaultPool ??
      (inspectedProject && (deps.readProjectByIdOrName || deps.readSessionProject)
        ? (projectId: string) => (projectId === inspectedProject.id ? inspectedProject.defaultPoolId : undefined)
        : undefined);
    const activeDeps: ActivePoolResolutionDeps | undefined =
      deps.readPool || readProjectDefaultPoolForResources
        ? {
            ...(deps.readPool ? { readPool: deps.readPool } : {}),
            ...(readProjectDefaultPoolForResources
              ? { readProjectDefaultPool: readProjectDefaultPoolForResources }
              : {}),
          }
        : undefined;
    const active = resolveActivePoolForContext(
      inspectingDifferentProject
        ? { projectId: inspectedProject?.id }
        : {
            sessionPoolId: callerSession?.poolId,
            sessionPoolAssignedBy: callerSession?.poolAssignedBy,
            agentId: requesterAgentId,
            projectId: inspectedProject?.id,
          },
      activeDeps,
    );
    const runId = deps.runId?.trim() || deps.operatorDeviceTurn?.runId?.trim() || undefined;
    const insideDenial = resolveOperatorDeviceDenial({
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      ...(runId && !deps.operatorDeviceTurn?.runId ? { runId } : {}),
      turnAct: true,
    });
    const hasOwnerAuthority =
      deps.senderIsOwner === false
        ? false
        : deps.senderIsOwner === true || (Boolean(runId && sessionKey) && isHeldRunOwnerTurn(runId, sessionKey));
    const canSeePairedComputers = deps.sandboxed !== true && insideDenial === undefined && hasOwnerAuthority;
    return ok({
      pools: canSeePairedComputers ? normalizedPools : normalizedPools.map(withoutSignInComputers),
      defaultPoolId: payload.defaultPoolId ?? DEFAULT_ACCOUNT_POOL_ID,
      activePoolId: active.poolId,
      activePoolSource: active.source,
      allowedPools,
      ...formatProjectPoolFields(inspectedProject),
    });
  }

  if (action === "project_resources") {
    const requestedProjectRef = typeof params.projectId === "string" ? params.projectId.trim() : "";
    let inspectedProject = sessionProject;
    if (requestedProjectRef) {
      const lookup = lookupProject(requestedProjectRef);
      if (lookup.status === "ambiguous") {
        return err(
          "ambiguous_project",
          `Project name "${requestedProjectRef}" is ambiguous; pass the project id instead.`,
        );
      }
      if (lookup.status === "not_found") {
        return err("not_found", `Project "${requestedProjectRef}" does not exist.`);
      }
      inspectedProject = lookup.project;
    }

    const runId = deps.runId?.trim() || deps.operatorDeviceTurn?.runId?.trim() || undefined;
    const insideDenial = resolveOperatorDeviceDenial({
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      ...(runId && !deps.operatorDeviceTurn?.runId ? { runId } : {}),
      turnAct: true,
    });
    const hasOwnerAuthority =
      deps.senderIsOwner === false
        ? false
        : deps.senderIsOwner === true || (Boolean(runId && sessionKey) && isHeldRunOwnerTurn(runId, sessionKey));
    // A sandboxed caller gets the redacted answer whatever its turn: the full one names the sign-ins' owners.
    const canSeePairedComputers = deps.sandboxed !== true && insideDenial === undefined && hasOwnerAuthority;

    const allowedPools = effectiveAllowedPoolsForProject(inspectedProject ?? undefined);
    const inspectedAgentId =
      typeof params.agentId === "string" && params.agentId.trim() ? params.agentId.trim() : undefined;
    const inspectingDifferentProject = Boolean(requestedProjectRef) && inspectedProject?.id !== sessionProject?.id;
    const readProjectDefaultPoolForResources =
      deps.readProjectDefaultPool ??
      (inspectedProject && (deps.readProjectByIdOrName || deps.readSessionProject)
        ? (projectId: string) => (projectId === inspectedProject.id ? inspectedProject.defaultPoolId : undefined)
        : undefined);
    const activeDeps: ActivePoolResolutionDeps | undefined =
      deps.readPool || readProjectDefaultPoolForResources
        ? {
            ...(deps.readPool ? { readPool: deps.readPool } : {}),
            ...(readProjectDefaultPoolForResources
              ? { readProjectDefaultPool: readProjectDefaultPoolForResources }
              : {}),
          }
        : undefined;
    const active = resolveActivePoolForContext(
      inspectingDifferentProject
        ? { ...(inspectedAgentId ? { agentId: inspectedAgentId } : {}), projectId: inspectedProject?.id }
        : {
            sessionPoolId: callerSession?.poolId,
            sessionPoolAssignedBy: callerSession?.poolAssignedBy,
            agentId: inspectedAgentId ?? requesterAgentId,
            projectId: inspectedProject?.id,
          },
      activeDeps,
    );

    const visiblePoolIds = new Set<string>([...allowedPools, active.poolId]);
    const poolsPayload = await rpc<{
      pools?: Array<
        AccountPool & {
          readyCount?: number;
          accountCount: number;
          allowedHarnessesPolicy?: PoolAllowedHarnessesPolicy;
          harnessSignIns?: Array<{
            profileId: string;
            provider: string;
            nodeId: string;
            home?: string;
            status: string;
            available: boolean;
          }>;
          harnessSignInCount?: number;
          harnessSignInStatus?: string;
        }
      >;
      defaultPoolId?: string;
    }>("pools.list", {});

    const scopedPoolsRaw = (poolsPayload.pools ?? [])
      .filter((pool) => visiblePoolIds.has(pool.id))
      .map((pool) => {
        const allowedHarnessesPolicy = pool.allowedHarnessesPolicy ?? resolvePoolAllowedHarnessesPolicy(pool);
        const { allowedHarnesses: _rawAllowed, ...rest } = pool;
        return {
          ...rest,
          ...(allowedHarnessesPolicy.mode === "restricted"
            ? { allowedHarnesses: [...allowedHarnessesPolicy.harnesses] }
            : {}),
          allowedHarnessesPolicy,
        };
      });

    const projectSignInRefs = new Map<
      string,
      {
        poolId: string;
        poolName: string;
        profileId: string;
        provider: string;
        nodeId: string;
        home?: string;
        status: string;
        available: boolean;
      }
    >();
    for (const pool of scopedPoolsRaw) {
      for (const signIn of pool.harnessSignIns ?? []) {
        if (!projectSignInRefs.has(signIn.profileId)) {
          projectSignInRefs.set(signIn.profileId, {
            poolId: pool.id,
            poolName: pool.name,
            ...signIn,
          });
        }
      }
      for (const ref of pool.harnessSignInRefs ?? []) {
        if (!projectSignInRefs.has(ref)) {
          const parsed = parseMachineSignInRef(ref, { requireRegisteredProvider: false });
          projectSignInRefs.set(ref, {
            poolId: pool.id,
            poolName: pool.name,
            profileId: ref,
            provider: parsed?.provider ?? "",
            nodeId: parsed?.nodeId ?? "",
            ...(parsed?.home ? { home: parsed.home } : {}),
            status: "unknown",
            available: false,
          });
        }
      }
    }

    const [eligiblePayload, modelsPayload, signInsPayload] = await Promise.all([
      canSeePairedComputers
        ? rpc<{
            harnesses?: Array<{ harness: string; eligible: boolean; code?: string; reason?: string }>;
          }>("routing.eligibleHarnesses", {
            ...(inspectedAgentId ? { agentId: inspectedAgentId } : {}),
            ...(inspectedProject?.id ? { projectId: inspectedProject.id } : {}),
            poolId: active.poolId,
            ...(sessionKey ? { requestedFrom: sessionKey } : {}),
            ...(runId ? { requestedRunId: runId } : {}),
          }).catch(() => undefined)
        : Promise.resolve(undefined),
      rpc<{
        models?: Array<{
          provider: string;
          id: string;
          connected?: boolean;
          billing?: string;
          decidedBy?: string;
          verdict?: { automatic: boolean; reason: string };
          servingRefusal?: { code: string };
        }>;
      }>("models.list", { poolId: active.poolId }).catch(() => undefined),
      canSeePairedComputers && projectSignInRefs.size > 0
        ? rpc<{
            signIns?: Array<{
              profileId?: string;
              harness: string;
              machine: string;
              nodeId: string;
              home?: string;
              storeId: string;
              customName?: string;
              signedIn: boolean;
              email: string | null;
              plan?: string;
              probeStatus: string;
              probeError?: string;
              limitHitsToday?: number;
            }>;
          }>("harnesses.signIns.list", {}).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const liveSignInByProfileId = new Map(
      (signInsPayload?.signIns ?? [])
        .filter((entry) => typeof entry.profileId === "string" && projectSignInRefs.has(entry.profileId))
        .map((entry) => [entry.profileId!, entry]),
    );

    const quotaHarnesses = canSeePairedComputers
      ? [
          ...new Set(
            [...projectSignInRefs.values()]
              .map(
                (ref) =>
                  liveSignInByProfileId.get(ref.profileId)?.harness ??
                  ownSignInHarnessOfProvider(ref.provider) ??
                  machineSignInHarnessOfProvider(ref.provider),
              )
              .filter((harness): harness is string => Boolean(harness)),
          ),
        ]
      : [];

    const quotaPayloads =
      canSeePairedComputers && quotaHarnesses.length > 0
        ? await Promise.all(
            quotaHarnesses.map(async (harness) => ({
              harness,
              payload: await rpc<{
                machines?: Array<{
                  nodeId: string;
                  home?: string;
                  storeId: string;
                  online: boolean;
                  quota?: MachineQuotaSnapshot;
                }>;
              }>("harnesses.quota.get", { harness }).catch(() => undefined),
            })),
          )
        : [];

    const activePoolRow = scopedPoolsRaw.find((pool) => pool.id === active.poolId);
    const activeAllowedPolicy = activePoolRow?.allowedHarnessesPolicy;
    const harnesses = Array.isArray(eligiblePayload?.harnesses)
      ? eligiblePayload.harnesses.map((entry) => ({
          harness: entry.harness,
          eligible: entry.eligible,
          status: classifyEligibleHarnessStatus(entry),
          ...(entry.code ? { code: entry.code } : {}),
          ...(entry.reason ? { reason: entry.reason } : {}),
        }))
      : POOL_HARNESS_IDS.map((harnessId) => {
          if (!activeAllowedPolicy) {
            return { harness: harnessId, eligible: false, status: "unknown" as ResourceAvailabilityStatus };
          }
          if (activeAllowedPolicy.mode === "invalid") {
            return {
              harness: harnessId,
              eligible: false,
              status: "unknown" as ResourceAvailabilityStatus,
              reason: activeAllowedPolicy.reason,
            };
          }
          if (activeAllowedPolicy.mode === "restricted" && !activeAllowedPolicy.harnesses.includes(harnessId)) {
            return {
              harness: harnessId,
              eligible: false,
              status: "excluded" as ResourceAvailabilityStatus,
              code: "pool_harness_not_allowed",
              reason: `Not allowed in ${activePoolRow?.name ?? active.poolId}.`,
            };
          }
          return { harness: harnessId, eligible: true, status: "available" as ResourceAvailabilityStatus };
        });

    const arcPolicy = resolvePoolAllowedHarnessesPolicy(active.pool ?? emptyDefaultFailClosedPool());
    const poolRefusal =
      arcPolicy.mode === "invalid"
        ? "pool_allowed_harnesses_invalid"
        : arcPolicy.mode === "restricted" && !arcPolicy.harnesses.includes("arc")
          ? "pool_harness_not_allowed"
          : undefined;
    const connectedIds = new Set(resolveProviderConnectivity(loadConfig()).ids.map(normalizeProviderId));
    /** A coding plan shares its base provider's accounts, and is routed to only when connected itself. */
    const planNotConnected = (provider: string): boolean =>
      normalizeProviderIdForAuth(provider) !== normalizeProviderId(provider) &&
      !connectedIds.has(normalizeProviderId(provider));
    const servesWithoutAccount = (provider: string): boolean => {
      const store = (deps.readAuthStore ?? defaultReadAuthStore)();
      const pool = active.pool ?? emptyDefaultFailClosedPool();
      return store !== null && keylessProviderServesChat({ cfg: loadConfig(), provider, pool, store });
    };
    /** `routable`: Arc may run the model by itself now, paid from the active pool. */
    const compatibleModels = (modelsPayload?.models ?? [])
      .filter((row) => row?.connected === true && typeof row.provider === "string" && typeof row.id === "string")
      .map((row) => {
        const billing = billingWords(row.billing);
        const refusal = poolRefusal ?? (planNotConnected(row.provider) ? "provider_not_connected" : undefined);
        const reason = refusal ?? row.servingRefusal?.code ?? row.verdict?.reason;
        // The verdict is this pool's, and counts stored accounts only: a provider served without one is asked apart.
        const routable =
          !refusal &&
          (row.verdict?.automatic === true ||
            (reason === "not_connected" &&
              (row.decidedBy === "nothing" || row.decidedBy === "allowed") &&
              servesWithoutAccount(row.provider)));
        return {
          model: `${row.provider}/${row.id}`,
          ...(billing ? { billing } : {}),
          ...(row.decidedBy ? { decidedBy: row.decidedBy } : {}),
          routable,
          ...(!routable && reason ? { reason } : {}),
        };
      });

    const rawMachineViews = safeList(
      deps.listMachineViews ?? (() => listMachineViews({}, { now: Date.now, sessionLabel: () => undefined })),
    );
    const quotaOnlineByNode = new Map<string, boolean>();
    const quotaByStoreKey = new Map<
      string,
      { online: boolean; allGroupsHeld: boolean; heldGroups: string[]; state?: string }
    >();
    for (const { harness, payload } of quotaPayloads) {
      for (const qm of payload?.machines ?? []) {
        quotaOnlineByNode.set(qm.nodeId, qm.online);
        const quota = qm.quota;
        const heldGroups =
          quota?.startHold?.heldGroups && quota.startHold.heldGroups.length > 0
            ? [...quota.startHold.heldGroups]
            : (quota?.groups ?? []).filter((group) => group.holdingStarts).map((group) => group.name);
        const allGroupsHeld =
          heldGroups.length > 0 &&
          (quota?.groups && quota.groups.length > 0 ? quota.groups.every((group) => group.holdingStarts) : true);
        const state = allGroupsHeld
          ? "held"
          : heldGroups.length > 0
            ? "partial_hold"
            : quota?.status === "ok"
              ? quota.stale
                ? "stale"
                : "ok"
              : quota?.status === "not_reported"
                ? (quota.reason ?? "not_reported")
                : undefined;
        const storeKey = `${harness}::${qm.nodeId}::${qm.home ?? ""}`;
        quotaByStoreKey.set(storeKey, {
          online: qm.online,
          allGroupsHeld,
          heldGroups,
          ...(state ? { state } : {}),
        });
      }
    }

    const machines = rawMachineViews
      .filter((view) => canSeePairedComputers || view.machine.kind === "local")
      .map((view) => {
        const running = view.seats.length;
        const limit = view.machine.seatLimit ?? null;
        const availableSeats = limit !== null ? Math.max(0, limit - running) : null;
        const online =
          view.machine.kind === "local"
            ? true
            : view.machine.kind === "sidekick"
              ? quotaOnlineByNode.get(view.machine.nodeId)
              : undefined;
        let status: ResourceAvailabilityStatus;
        if (online === false) {
          status = "offline";
        } else if (limit !== null && running >= limit) {
          status = "busy";
        } else if (online === true || view.machine.kind === "local" || limit !== null) {
          status = "available";
        } else {
          status = "unknown";
        }
        return {
          name: view.machine.name,
          kind: view.machine.kind,
          status,
          running,
          limit,
          ...(availableSeats !== null ? { availableSeats } : {}),
        };
      });

    const fixedSignIns = canSeePairedComputers
      ? [...projectSignInRefs.values()].map((ref) => {
          const live = liveSignInByProfileId.get(ref.profileId);
          const refHarness =
            live?.harness ?? ownSignInHarnessOfProvider(ref.provider) ?? machineSignInHarnessOfProvider(ref.provider);
          const quota = refHarness ? quotaByStoreKey.get(`${refHarness}::${ref.nodeId}::${ref.home ?? ""}`) : undefined;
          const status = classifySignInAvailability({
            probeStatus: live?.probeStatus,
            signedIn: live?.signedIn,
            storeStatus: ref.status,
            available: ref.available,
            quotaHeld: quota?.allGroupsHeld,
          });
          return {
            profileId: ref.profileId,
            poolId: ref.poolId,
            status,
            ...(live?.harness ? { harness: live.harness } : {}),
            ...(live?.machine ? { machine: live.machine } : {}),
            ...(ref.home ? { home: ref.home } : {}),
            ...(live?.customName ? { label: live.customName } : {}),
            ...(live?.plan ? { plan: live.plan } : {}),
            ...(live?.email ? { email: live.email } : {}),
            ...(quota?.state
              ? {
                  quotaState: quota.state,
                  quotaHeld: quota.allGroupsHeld,
                  ...(quota.heldGroups.length > 0 ? { quotaHeldGroups: quota.heldGroups } : {}),
                }
              : {}),
          };
        })
      : {
          redacted: true as const,
          count: projectSignInRefs.size,
          availableCount: [...projectSignInRefs.values()].filter((ref) => ref.available).length,
        };

    const returnedPools = canSeePairedComputers
      ? scopedPoolsRaw
      : scopedPoolsRaw.map((pool) => sanitizePoolRowForRedactedCaller(pool as unknown as Record<string, unknown>));

    return ok({
      ...formatProjectPoolFields(inspectedProject),
      activePoolId: active.poolId,
      activePoolSource: active.source,
      allowedPools,
      pools: returnedPools,
      harnesses,
      compatibleModels,
      machines,
      fixedSignIns,
      ...(canSeePairedComputers ? {} : { pairedComputersRedacted: true as const }),
    });
  }

  if (action === "set_pool_placement") {
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: pool placement can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }
    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      return err("invalid_params", "set_pool_placement requires a valid poolId (e.g. 'default', 'g1').");
    }
    if (!("placement" in params) || params.placement === undefined) {
      return err(
        "invalid_params",
        `set_pool_placement requires placement: one of ${PLACEMENT_STRATEGIES.join(", ")}, 'inherit', or null.`,
      );
    }
    let nextPlacement: PlacementStrategy | null;
    if (params.placement === null || params.placement === "" || params.placement === "inherit") {
      nextPlacement = null;
    } else {
      try {
        nextPlacement = normalizeAccountPoolPlacement(params.placement) ?? null;
      } catch {
        const rendered = typeof params.placement === "string" ? params.placement : JSON.stringify(params.placement);
        return err(
          "invalid_params",
          `Invalid placement "${rendered}": use ${PLACEMENT_STRATEGIES.join(", ")}, 'inherit', or null.`,
        );
      }
    }

    // Every turn raises a `pool-assign` card, the operator's own chat included: an agent steered inside that chat
    // must not change how a pool's accounts are used with no yes. Only the operator's Approve writes it
    // (`applyPoolAssignRequest`).
    const targetPool = resolvePoolSummary(poolId, readPool);
    if (!targetPool) {
      return err("not_found", `Account pool "${poolId}" does not exist. Use action='pools' to list pools.`);
    }
    const payerSummary = describePoolPayer(targetPool);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : nextPlacement
          ? `Set account placement for ${targetPool.name} (${payerSummary}) to ${nextPlacement}.`
          : `Reset account placement for ${targetPool.name} (${payerSummary}) to inherit the install setting.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change: {
        kind: "pool-assign",
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
        targetKind: "placement",
        targetId: targetPool.id,
        coversChildren: true,
        placement: nextPlacement,
      },
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
        placement: nextPlacement,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      placement: nextPlacement,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  if (action === "create_pool") {
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: account pools can only be created from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }

    const existingPools = safeList(deps.listPools ?? listAccountPools);
    const existingIds = new Set(existingPools.map((pool) => pool.id));
    if (params.name !== undefined && typeof params.name !== "string") {
      return err("invalid_params", "Pool name must be a string up to 120 characters.");
    }
    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    if (/[\r\n]/u.test(rawName)) {
      return err("invalid_params", "Pool name must be a single line.");
    }
    const name = rawName || nextAutoPoolName(existingPools);
    if (name.length > 120) {
      return err("invalid_params", "Pool name must be 120 characters or fewer.");
    }
    const poolId = generateUniquePoolId(name, existingIds);

    const authStore = deps.readAuthStore ? deps.readAuthStore() : defaultReadAuthStore();
    if (params.accountOrder !== undefined && !Array.isArray(params.accountOrder)) {
      return err("invalid_params", "accountOrder must be an array of profile IDs.");
    }
    const accountOrder = Array.isArray(params.accountOrder)
      ? filterOutMachineProfiles(normalizeAccountPoolOrder(params.accountOrder), authStore)
      : [];

    let disabledKinds: Partial<Record<RoutingKind, true>> | undefined;
    if (params.disabledKinds !== undefined && params.disabledKinds !== null) {
      if (typeof params.disabledKinds !== "object" || Array.isArray(params.disabledKinds)) {
        return err("invalid_params", "disabledKinds must be an object mapping routing kinds to true.");
      }
      disabledKinds = normalizeAccountPoolDisabledKinds(params.disabledKinds);
    }

    let strategy: AccountPoolStrategy | undefined;
    if (params.strategy !== undefined) {
      try {
        strategy = normalizeAccountPoolStrategy(params.strategy);
      } catch {
        return err("invalid_params", "Invalid pool strategy.");
      }
    }

    let placement: PlacementStrategy | undefined;
    if (
      "placement" in params &&
      params.placement !== undefined &&
      params.placement !== null &&
      params.placement !== "" &&
      params.placement !== "inherit"
    ) {
      try {
        placement = normalizeAccountPoolPlacement(params.placement);
      } catch {
        return err("invalid_params", `Invalid placement: use ${PLACEMENT_STRATEGIES.join(", ")}, 'inherit', or null.`);
      }
    }

    let harnessSignInRefs: string[] | undefined;
    let addedHarnessSignIns: PoolAssignAddedSignInSummary[] | undefined;
    if ("harnessSignInRefs" in params && params.harnessSignInRefs !== undefined && params.harnessSignInRefs !== null) {
      if (deps.sandboxed === true) {
        return err(
          "sandboxed",
          "routing action=create_pool with harnessSignInRefs is not available to a sandboxed session. Nothing was changed.",
        );
      }
      try {
        harnessSignInRefs = normalizeAccountPoolHarnessSignInRefs(params.harnessSignInRefs);
      } catch (error) {
        return err("invalid_params", error instanceof Error ? error.message : String(error));
      }
      if (harnessSignInRefs && harnessSignInRefs.length > 0) {
        const resolvedByRef = new Map<string, MachineSignInCredential>();
        for (const ref of harnessSignInRefs) {
          const cred = resolveMachineSignInRef(ref, authStore);
          if (!cred) {
            return err(
              "not_found",
              `Harness sign-in "${ref}" does not exist or is not an active machine sign-in. Connect it on its computer first.`,
            );
          }
          resolvedByRef.set(ref, cred);
        }
        const machines = safeList(deps.listMachines ?? listMachines);
        const machinesByNodeId = new Map<string, MachineRecord>();
        const machinesByName = new Map<string, MachineRecord>();
        for (const machine of machines) {
          machinesByName.set(machine.name.trim().toLowerCase(), machine);
          if (machine.kind === "sidekick") {
            machinesByNodeId.set(machine.nodeId, machine);
          }
        }
        const projects = safeList(deps.listProjects ?? listProjects);
        const agentHarnesses = safeList(deps.listAgentHarnesses ?? listAgentHarnesses);
        addedHarnessSignIns = harnessSignInRefs.map((ref) =>
          resolveSignInDisplayFacts({
            ref,
            cred: resolvedByRef.get(ref)!,
            targetPoolId: poolId,
            allPools: existingPools,
            projects,
            servedProjectIds: new Set(),
            poolServesNoProject: true,
            machinesByNodeId,
            machinesByName,
            agentHarnesses,
            listProjectIdsForAgents: deps.listProjectIdsForAgents,
          }),
        );
      }
    }

    let allowedHarnesses: PoolHarnessId[] | undefined;
    if ("allowedHarnesses" in params && params.allowedHarnesses !== undefined && params.allowedHarnesses !== null) {
      try {
        allowedHarnesses = normalizeAccountPoolAllowedHarnesses(params.allowedHarnesses);
      } catch (error) {
        return err("invalid_params", error instanceof Error ? error.message : String(error));
      }
    }

    let accountOtherPools: Record<string, string[]> | undefined;
    try {
      accountOtherPools = otherPoolsOfAccounts(accountOrder, poolId, deps);
    } catch (error) {
      log.warn(`evt=pool-create-accounts-check-failed error=${String(error)}`);
      return err(
        POOL_CHECK_FAILED,
        `Arc couldn't check which pools these accounts are already in, so ${name} wasn't created. Try again in a moment.`,
      );
    }
    const payerSummary = describePoolPayer({ id: poolId, name, isDefault: false });
    const change = {
      kind: "pool-assign" as const,
      poolId,
      poolName: name,
      payerSummary,
      targetKind: "pool-create" as const,
      targetId: poolId,
      coversChildren: true,
      ...(accountOrder.length > 0 ? { accountOrder } : {}),
      ...(accountOtherPools ? { accountOtherPools } : {}),
      ...(disabledKinds ? { disabledKinds } : {}),
      ...(strategy ? { strategy } : {}),
      ...(placement ? { placement } : {}),
      ...(harnessSignInRefs ? { harnessSignInRefs } : {}),
      ...(addedHarnessSignIns ? { addedHarnessSignIns } : {}),
      ...(allowedHarnesses ? { allowedHarnesses } : {}),
    };
    const defaultWords = describePoolAssignChangeAsked(change);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `${defaultWords.charAt(0).toUpperCase()}${defaultWords.slice(1)}.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change,
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId,
        poolName: name,
        payerSummary,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId,
      poolName: name,
      payerSummary,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  if (action === "update_pool") {
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: account pools can only be updated from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }

    if ("harnessSignInRefs" in params && params.harnessSignInRefs !== undefined) {
      return err(
        "invalid_params",
        "Use action='set_pool_harness_sign_ins' to change a pool's harness sign-in references so the confirmation card shows each sign-in's machine and project details.",
      );
    }
    if ("allowedHarnesses" in params && params.allowedHarnesses !== undefined) {
      return err("invalid_params", "Use action='set_pool_allowed_harnesses' to change a pool's allowed harnesses.");
    }

    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      return err("invalid_params", "update_pool requires a valid poolId (e.g. 'default', 'studio').");
    }

    const authStore = deps.readAuthStore ? deps.readAuthStore() : defaultReadAuthStore();
    const readWithRevision = deps.readPoolWithRevision ?? readAccountPoolWithRevision;
    const storedEntry = deps.readPool && !deps.readPoolWithRevision ? undefined : readWithRevision(poolId);
    let targetPool = storedEntry?.pool ?? readPool(poolId);
    let expectedRevision: string | null = storedEntry ? storedEntry.revision : null;
    if (!targetPool && poolId === DEFAULT_ACCOUNT_POOL_ID) {
      targetPool = isRoutingStorePoolsLost()
        ? emptyDefaultFailClosedPool()
        : synthesizeDefaultPoolFromAuthStore(authStore);
      expectedRevision = computeAccountPoolRevision(targetPool);
    } else if (targetPool && !storedEntry) {
      expectedRevision = computeAccountPoolRevision(targetPool);
    }
    if (!targetPool) {
      return err("not_found", `Account pool "${poolId}" does not exist. Use action='pools' to list pools.`);
    }

    let nextPoolName: string | undefined;
    if (params.name !== undefined) {
      const trimmed = typeof params.name === "string" ? params.name.trim() : "";
      if (!trimmed || trimmed.length > 120 || /[\r\n]/u.test(trimmed)) {
        return err("invalid_params", "Pool name must be a non-empty single-line string up to 120 characters.");
      }
      nextPoolName = trimmed;
    }

    let nextAccountOrder: string[] | undefined;
    if (params.accountOrder !== undefined) {
      if (!Array.isArray(params.accountOrder)) {
        return err("invalid_params", "accountOrder must be an array of profile IDs.");
      }
      nextAccountOrder = filterOutMachineProfiles(normalizeAccountPoolOrder(params.accountOrder), authStore);
    }

    let nextDisabledKinds: Partial<Record<RoutingKind, true>> | null | undefined;
    if ("disabledKinds" in params && params.disabledKinds !== undefined) {
      if (params.disabledKinds === null) {
        nextDisabledKinds = null;
      } else if (typeof params.disabledKinds !== "object" || Array.isArray(params.disabledKinds)) {
        return err("invalid_params", "disabledKinds must be an object mapping routing kinds to true, or null.");
      } else {
        nextDisabledKinds = normalizeAccountPoolDisabledKinds(params.disabledKinds) ?? null;
      }
    }

    let nextStrategy: AccountPoolStrategy | undefined;
    if (params.strategy !== undefined) {
      try {
        nextStrategy = normalizeAccountPoolStrategy(params.strategy);
      } catch {
        return err("invalid_params", "Invalid pool strategy.");
      }
    }

    let nextPlacement: PlacementStrategy | null | undefined;
    if ("placement" in params && params.placement !== undefined) {
      if (params.placement === null || params.placement === "" || params.placement === "inherit") {
        nextPlacement = null;
      } else {
        try {
          nextPlacement = normalizeAccountPoolPlacement(params.placement) ?? null;
        } catch {
          return err(
            "invalid_params",
            `Invalid placement: use ${PLACEMENT_STRATEGIES.join(", ")}, 'inherit', or null.`,
          );
        }
      }
    }

    if (
      nextPoolName === undefined &&
      nextAccountOrder === undefined &&
      nextDisabledKinds === undefined &&
      nextStrategy === undefined &&
      nextPlacement === undefined
    ) {
      return err(
        "invalid_params",
        "update_pool requires at least one field to change: name, accountOrder, disabledKinds, strategy, or placement.",
      );
    }

    let accountOtherPools: Record<string, string[]> | undefined;
    if (nextAccountOrder !== undefined) {
      const currentAccounts = targetPool.accountOrder;
      let orphans: AccountLeftUnpooled[];
      try {
        accountOtherPools = otherPoolsOfAccounts(
          nextAccountOrder.filter((id) => !currentAccounts.includes(id)),
          targetPool.id,
          deps,
        );
        orphans = listAccountsLeftUnpooled(new Map([[targetPool.id, nextAccountOrder]]));
      } catch (error) {
        log.warn(`evt=pool-update-accounts-check-failed pool=${targetPool.id} error=${String(error)}`);
        return err(POOL_CHECK_FAILED, formatPoolAccountsUnreadableMessage(targetPool.name, error));
      }
      if (orphans.length > 0) {
        const orphanAccountIds = orphans.map((o) => o.id);
        const accounts = deps.sandboxed === true ? orphans.map((o) => ({ id: o.id, name: o.id })) : orphans;
        return err(
          "pool_remove_last_pool",
          `${orphanAccountIds.join(", ")} would be left in no pool. Removing an account from its last pool disconnects it, which must be confirmed explicitly through disconnect rather than a pool update. Nothing was changed.`,
          { orphanAccountIds, accounts },
        );
      }
    }

    let affectedWork: ReturnType<typeof collectAffectedWorkForPool>;
    try {
      affectedWork = collectAffectedWorkForPool(targetPool.id, deps);
    } catch (error) {
      log.warn(`evt=pool-update-users-check-failed pool=${targetPool.id} error=${String(error)}`);
      return err(POOL_CHECK_FAILED, formatPoolUsersUnreadableMessage(targetPool.name, error, "changed"));
    }
    const { affectedProjects, affectedAgents, boundApiKeyCount } = affectedWork;
    const payerSummary = describePoolPayer(targetPool);
    const change = {
      kind: "pool-assign" as const,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      targetKind: "pool-update" as const,
      targetId: targetPool.id,
      coversChildren: true,
      expectedRevision,
      ...(nextPoolName !== undefined ? { nextPoolName } : {}),
      ...(nextAccountOrder !== undefined
        ? {
            accountOrder: nextAccountOrder,
            previousAccountOrder: filterOutMachineProfiles(targetPool.accountOrder, authStore),
            // The question comes back to the agent: a sandboxed one's card keeps the ids, which its answers stand in for.
            ...poolListCardFacts(authStore, targetPool.accountOrder, nextAccountOrder, {
              withNames: deps.sandboxed !== true,
            }),
            ...(accountOtherPools ? { accountOtherPools } : {}),
          }
        : {}),
      ...(nextDisabledKinds !== undefined
        ? { disabledKinds: nextDisabledKinds, previousDisabledKinds: targetPool.disabledKinds ?? null }
        : {}),
      ...(nextStrategy !== undefined ? { strategy: nextStrategy } : {}),
      ...(nextPlacement !== undefined ? { placement: nextPlacement } : {}),
      ...(affectedProjects.length > 0 ? { affectedProjects } : {}),
      ...(affectedAgents.length > 0 ? { affectedAgents } : {}),
      ...(boundApiKeyCount > 0 ? { boundApiKeyCount } : {}),
    };
    const defaultWords = describePoolAssignChangeAsked(change);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `${defaultWords.charAt(0).toUpperCase()}${defaultWords.slice(1)}.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change,
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      affectedProjects,
      affectedAgents,
      boundApiKeyCount,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  if (action === "delete_pool") {
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: account pools can only be deleted from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }

    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      return err("invalid_params", "delete_pool requires a valid poolId.");
    }
    if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
      return err("invalid_params", "Default Pool cannot be deleted.");
    }

    const targetPool = readPool(poolId);
    if (!targetPool) {
      return err("not_found", `Account pool "${poolId}" does not exist. Use action='pools' to list pools.`);
    }

    // The reader and the words `pools.delete` uses, read again when the card is approved (`applyPoolAssignRequest`).
    let users: AccountPoolUser[];
    try {
      users = listAccountPoolUsers(targetPool.id);
    } catch (error) {
      log.warn(`evt=pool-delete-users-check-failed id=${targetPool.id} error=${String(error)}`);
      return err(POOL_CHECK_FAILED, formatPoolUsersUnreadableMessage(targetPool.name, error));
    }
    if (users.length > 0) {
      const refusalUsers =
        deps.sandboxed === true
          ? users.map((user) => (user.kind === "account" ? { ...user, name: user.id } : user))
          : users;
      const refusal = buildPoolInUseRefusal({ poolId: targetPool.id, poolName: targetPool.name, users: refusalUsers });
      return err(refusal.code, refusal.message, {
        poolId: refusal.poolId,
        poolName: refusal.poolName,
        users: refusal.users,
      });
    }

    const signInRefs = targetPool.harnessSignInRefs ?? [];
    if (deps.sandboxed === true && (signInRefs.length > 0 || targetPool.harnessSignInRefsError)) {
      return err(
        "sandboxed",
        "routing action=delete_pool is not available to a sandboxed session for pools with harness sign-ins. Nothing was changed.",
      );
    }
    const signInLabels = labelsOfRemovedSignIns(signInRefs, deps);
    const payerSummary = describePoolPayer(targetPool);
    const change = {
      kind: "pool-assign" as const,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      targetKind: "pool-delete" as const,
      targetId: targetPool.id,
      coversChildren: true,
      ...(targetPool.accountOrder.length > 0 ? { accountOrder: targetPool.accountOrder } : {}),
      // An emptied list is `[]` and a pool that never had one is `null`: approval compares them as they are stored.
      previousHarnessSignInRefs: targetPool.harnessSignInRefs ?? null,
      ...(targetPool.harnessSignInRefsError ? { previousHarnessSignInRefsInvalid: true as const } : {}),
      ...(signInLabels ? { removedHarnessSignInLabels: signInLabels } : {}),
    };
    const defaultWords = describePoolAssignChangeAsked(change);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `${defaultWords.charAt(0).toUpperCase()}${defaultWords.slice(1)}.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change,
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      harnessSignInCount: signInRefs.length,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  if (action === "set_placement_stop") {
    return await setPlacementStop(params, deps, { sessionKey, requesterAgentId });
  }

  if (action === "set_pool_harness_sign_ins") {
    // Its card and answers name the sign-ins: never for a sandboxed session, whatever its turn.
    if (deps.sandboxed === true) {
      return err(
        "sandboxed",
        "routing action=set_pool_harness_sign_ins is not available to a sandboxed session. Nothing was changed.",
      );
    }
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: pool harness sign-in references can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }
    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      return err("invalid_params", "set_pool_harness_sign_ins requires a valid poolId (e.g. 'default', 'g1').");
    }
    if (!("harnessSignInRefs" in params) || params.harnessSignInRefs === undefined) {
      return err(
        "invalid_params",
        "set_pool_harness_sign_ins requires harnessSignInRefs: an array of machine sign-in account ids (<provider>:<nodeId>[~<home>]), [] to leave the pool with no sign-ins, or null (same when the pool already has a list; changes nothing if it never had one).",
      );
    }
    let nextRefs: string[] | null;
    try {
      nextRefs = normalizeAccountPoolHarnessSignInRefs(params.harnessSignInRefs) ?? null;
    } catch (error) {
      return err("invalid_params", error instanceof Error ? error.message : String(error));
    }
    const targetPool = resolvePoolSummary(poolId, readPool);
    if (!targetPool) {
      return err("not_found", `Account pool "${poolId}" does not exist. Use action='pools' to list pools.`);
    }
    const authStore = deps.readAuthStore ? deps.readAuthStore() : defaultReadAuthStore();
    const resolvedByRef = new Map<string, MachineSignInCredential>();
    if (nextRefs) {
      for (const ref of nextRefs) {
        const cred = resolveMachineSignInRef(ref, authStore);
        if (!cred) {
          return err(
            "not_found",
            `Harness sign-in "${ref}" does not exist or is not an active machine sign-in. Connect it on its computer first.`,
          );
        }
        resolvedByRef.set(ref, cred);
      }
    }
    const previousHarnessSignInRefs =
      targetPool.harnessSignInRefs !== undefined ? [...targetPool.harnessSignInRefs] : null;
    const previousHarnessSignInRefsInvalid = Boolean(targetPool.harnessSignInRefsError);
    const prevSet = new Set(previousHarnessSignInRefs ?? []);
    const nextSet = new Set(nextRefs ?? []);
    const addedRefs = (nextRefs ?? []).filter((ref) => !prevSet.has(ref));
    const removedRefs = (previousHarnessSignInRefs ?? []).filter((ref) => !nextSet.has(ref));

    const machines = safeList(deps.listMachines ?? listMachines);
    const machinesByNodeId = new Map<string, MachineRecord>();
    const machinesByName = new Map<string, MachineRecord>();
    for (const machine of machines) {
      machinesByName.set(machine.name.trim().toLowerCase(), machine);
      if (machine.kind === "sidekick") {
        machinesByNodeId.set(machine.nodeId, machine);
      }
    }

    let addedHarnessSignIns: PoolAssignAddedSignInSummary[] | undefined;
    let poolServesNoProject = false;
    if (addedRefs.length > 0) {
      const allPools = safeList(deps.listPools ?? listAccountPools);
      const projects = safeList(deps.listProjects ?? listProjects);
      const agentHarnesses = safeList(deps.listAgentHarnesses ?? listAgentHarnesses);
      const servedProjectIds = projectIdsServedByPool(targetPool.id, projects);
      poolServesNoProject = servedProjectIds.size === 0;
      addedHarnessSignIns = addedRefs.map((ref) =>
        resolveSignInDisplayFacts({
          ref,
          cred: resolvedByRef.get(ref)!,
          targetPoolId: targetPool.id,
          allPools,
          projects,
          servedProjectIds,
          poolServesNoProject,
          machinesByNodeId,
          machinesByName,
          agentHarnesses,
          listProjectIdsForAgents: deps.listProjectIdsForAgents,
        }),
      );
    }

    let removedHarnessSignInLabels: Record<string, string> | undefined;
    if (removedRefs.length > 0) {
      const labels: Record<string, string> = {};
      for (const ref of removedRefs) {
        const label = resolveRemovedSignInLabel(ref, authStore, machinesByNodeId);
        if (label) {
          labels[ref] = label;
        }
      }
      if (Object.keys(labels).length > 0) {
        removedHarnessSignInLabels = labels;
      }
    }

    const payerSummary = describePoolPayer(targetPool);
    const change = {
      kind: "pool-assign" as const,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      targetKind: "harness-sign-ins" as const,
      targetId: targetPool.id,
      coversChildren: true,
      harnessSignInRefs: nextRefs,
      previousHarnessSignInRefs,
      ...(previousHarnessSignInRefsInvalid ? { previousHarnessSignInRefsInvalid: true as const } : {}),
      ...(addedHarnessSignIns ? { addedHarnessSignIns } : {}),
      ...(removedHarnessSignInLabels ? { removedHarnessSignInLabels } : {}),
      ...(poolServesNoProject ? { poolServesNoProject: true as const } : {}),
    };
    const defaultWords = describePoolAssignChangeAsked(change);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `${defaultWords.charAt(0).toUpperCase()}${defaultWords.slice(1)}.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change,
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
        harnessSignInRefs: nextRefs,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      harnessSignInRefs: nextRefs,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  if (action === "set_pool_allowed_harnesses") {
    const turn: OperatorDeviceTurn = {
      ...deps.operatorDeviceTurn,
      ...(sessionKey && !deps.operatorDeviceTurn?.sessionKey ? { sessionKey } : {}),
      ...(requesterAgentId && !deps.operatorDeviceTurn?.agentId ? { agentId: requesterAgentId } : {}),
      turnAct: true,
    };
    const denial = resolveOperatorDeviceDenial(turn);
    if (denial) {
      return err(
        "operator_only",
        `Refused: pool allowed harnesses can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
      );
    }
    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      return err("invalid_params", "set_pool_allowed_harnesses requires a valid poolId (e.g. 'default', 'g1').");
    }
    if (!("allowedHarnesses" in params) || params.allowedHarnesses === undefined) {
      return err(
        "invalid_params",
        `set_pool_allowed_harnesses requires allowedHarnesses: a non-empty array from ${POOL_HARNESS_IDS.join(", ")}, or null for all compatible.`,
      );
    }
    let nextAllowed: PoolHarnessId[] | null;
    try {
      nextAllowed = normalizeAccountPoolAllowedHarnesses(params.allowedHarnesses) ?? null;
    } catch (error) {
      return err("invalid_params", error instanceof Error ? error.message : String(error));
    }
    const targetPool = resolvePoolSummary(poolId, readPool);
    if (!targetPool) {
      return err("not_found", `Account pool "${poolId}" does not exist. Use action='pools' to list pools.`);
    }
    const previousAllowedHarnessesInvalid = Boolean(targetPool.allowedHarnessesError);
    const previousAllowedHarnesses =
      !previousAllowedHarnessesInvalid && targetPool.allowedHarnesses && targetPool.allowedHarnesses.length > 0
        ? [...targetPool.allowedHarnesses]
        : null;
    const payerSummary = describePoolPayer(targetPool);
    const change = {
      kind: "pool-assign" as const,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      targetKind: "allowed-harnesses" as const,
      targetId: targetPool.id,
      coversChildren: true,
      allowedHarnesses: nextAllowed,
      previousAllowedHarnesses,
      ...(previousAllowedHarnessesInvalid ? { previousAllowedHarnessesInvalid: true as const } : {}),
    };
    const defaultWords = describePoolAssignChangeAsked(change);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `${defaultWords.charAt(0).toUpperCase()}${defaultWords.slice(1)}.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change,
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: turn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: targetPool.id,
        poolName: targetPool.name,
        payerSummary,
        allowedHarnesses: nextAllowed,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: targetPool.id,
      poolName: targetPool.name,
      payerSummary,
      allowedHarnesses: nextAllowed,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  const project = sessionProject;
  const allowedPools = effectiveAllowedPoolsForProject(project ?? undefined);

  if (action === "check_pool_capability") {
    const rawKind = typeof params.kind === "string" ? params.kind.trim() : "";
    if (!isRoutingKind(rawKind)) {
      return err("invalid_params", `check_pool_capability needs kind: one of ${ROUTING_KINDS.join(", ")}.`);
    }
    const modelRef = typeof params.modelRef === "string" ? params.modelRef.trim() : "";
    if (!modelRef) {
      return err("invalid_params", "check_pool_capability needs modelRef (e.g. 'openai/gpt-image-2').");
    }
    const requestedPoolId =
      typeof params.poolId === "string" && params.poolId.trim()
        ? params.poolId.trim().toLowerCase()
        : payingPoolIdOf(
            resolveActivePoolForContext({
              sessionPoolId: callerSession?.poolId,
              sessionPoolAssignedBy: callerSession?.poolAssignedBy,
              agentId: requesterAgentId,
              projectId: project?.id,
            }),
          );

    const checked = evaluatePoolCapabilityWithAlternative({
      kind: rawKind,
      modelRef,
      activePoolId: requestedPoolId,
      allowedPools,
    });
    return ok({
      poolId: requestedPoolId,
      kind: rawKind,
      modelRef,
      usable: checked.activeVerdict.automatic,
      automatic: checked.activeVerdict.automatic,
      pickable: checked.activeVerdict.pickable,
      enabled: checked.activeVerdict.enabled,
      reason: checked.activeVerdict.reason,
      explanation:
        deps.sandboxed === true
          ? explanationWithoutAccountName(checked.activeVerdict)
          : checked.activeVerdict.explanation,
      canBill: checked.activeVerdict.canBill,
      billingPhrase: checked.activeVerdict.billingPhrase,
      readyProfiles: checked.activeVerdict.readyProfiles,
      ...(checked.alternative
        ? {
            alternativePool: {
              poolId: checked.alternative.poolId,
              poolName: checked.alternative.poolName,
              payerSummary: checked.alternative.payerSummary,
              withinProjectAllowedPools: checked.alternative.withinProjectAllowedPools,
              automatic: checked.alternative.verdict.automatic,
              pickable: checked.alternative.verdict.pickable,
              readyProfiles: checked.alternative.verdict.readyProfiles,
            },
          }
        : {}),
    });
  }

  // action === "assign_pool"
  const rawScope = params.scope;
  if (rawScope !== undefined && rawScope !== "session" && rawScope !== "agent" && rawScope !== "project") {
    return err("invalid_params", 'assign_pool scope must be "session", "agent", or "project".');
  }
  const scope: "session" | "agent" | "project" = rawScope ?? "session";

  if (scope === "project") {
    const requestedProjectRef = typeof params.projectId === "string" ? params.projectId.trim() : "";
    let targetProject = project;
    if (requestedProjectRef) {
      const lookup = lookupProject(requestedProjectRef);
      if (lookup.status === "ambiguous") {
        return err(
          "ambiguous_project",
          `Project name "${requestedProjectRef}" is ambiguous; pass the project id instead.`,
        );
      }
      if (lookup.status === "not_found") {
        return err("not_found", `Project "${requestedProjectRef}" does not exist.`);
      }
      targetProject = lookup.project;
    }
    if (!targetProject) {
      return err(
        "invalid_params",
        "assign_pool with scope='project' needs projectId (or a session assigned to a project).",
      );
    }

    let nextDefaultPoolId: string | null | undefined;
    if ("poolId" in params && params.poolId !== undefined) {
      if (params.poolId === null || params.poolId === "") {
        nextDefaultPoolId = null;
      } else if (typeof params.poolId !== "string") {
        return err("invalid_params", "poolId must be an account pool id string or null.");
      } else {
        let normalized: string;
        try {
          normalized = normalizeAccountPoolId(params.poolId);
        } catch {
          return err("invalid_params", `Invalid poolId: "${params.poolId}".`);
        }
        const resolved = resolvePoolSummary(normalized, readPool);
        if (!resolved) {
          return err("not_found", `Account pool "${normalized}" does not exist. Use action='pools' to list pools.`);
        }
        nextDefaultPoolId = resolved.id;
      }
    }

    let nextAllowedPools: string[] | null | undefined;
    const allowedPoolNames: Record<string, string> = {};
    const allowedPoolPayers: Record<string, string> = {};
    if ("allowedPools" in params && params.allowedPools !== undefined) {
      if (params.allowedPools === null) {
        nextAllowedPools = null;
      } else if (!Array.isArray(params.allowedPools)) {
        return err("invalid_params", "allowedPools must be an array of account pool ids or null.");
      } else {
        const normalizedList: string[] = [];
        for (const rawId of params.allowedPools) {
          let normalized: string;
          try {
            normalized = normalizeAccountPoolId(rawId);
          } catch {
            return err("invalid_params", `Invalid pool ID in allowedPools: "${String(rawId)}".`);
          }
          const resolved = resolvePoolSummary(normalized, readPool);
          if (!resolved) {
            return err("not_found", `Account pool "${normalized}" does not exist. Use action='pools' to list pools.`);
          }
          if (!normalizedList.includes(resolved.id)) {
            normalizedList.push(resolved.id);
          }
          allowedPoolNames[resolved.id] = resolved.name;
          allowedPoolPayers[resolved.id] = describePoolPayer(resolved);
        }
        nextAllowedPools = normalizedList.length > 0 ? normalizedList : null;
      }
    }

    if (nextDefaultPoolId === undefined && nextAllowedPools === undefined) {
      return err("invalid_params", "assign_pool with scope='project' needs poolId (default pool) and/or allowedPools.");
    }

    const previousAllowedPools = effectiveAllowedPoolsForProject(targetProject);
    // The card names the pool that pays after the change. One that isn't on this Arc gets no card: a pool made later
    // with its id would pay without any card having named it.
    const payingPoolId = projectPoolIdAfter(targetProject, {
      defaultPoolId: nextDefaultPoolId,
      allowedPools: nextAllowedPools,
    });
    const primaryPool = resolvePoolSummary(payingPoolId, readPool);
    if (!primaryPool) {
      // A store that can't be read finds no pool either: that says nothing about whether this one is here.
      if (!deps.readPool && !isRoutingStoreAvailable()) {
        return err(
          "unavailable",
          "This Arc's account pools can't be read right now, so nothing was asked or changed. Try again later.",
        );
      }
      return err(
        "project_pool_missing",
        formatProjectPoolMissingMessage(targetProject.name ?? targetProject.id, payingPoolId),
        { projectId: targetProject.id, missingPoolId: payingPoolId },
      );
    }
    const payerSummary = describePoolPayer(primaryPool);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `Update account pool settings for project ${targetProject.name ?? targetProject.id} (${payerSummary}).`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change: {
        kind: "pool-assign",
        poolId: primaryPool.id,
        poolName: primaryPool.name,
        payerSummary,
        targetKind: "project",
        targetId: targetProject.id,
        coversChildren: true,
        projectId: targetProject.id,
        ...(targetProject.name ? { projectName: targetProject.name } : {}),
        ...(nextDefaultPoolId !== undefined ? { defaultPoolId: nextDefaultPoolId } : {}),
        ...(nextAllowedPools !== undefined ? { allowedPools: nextAllowedPools } : {}),
        ...(Object.keys(allowedPoolNames).length > 0 ? { allowedPoolNames } : {}),
        ...(Object.keys(allowedPoolPayers).length > 0 ? { allowedPoolPayers } : {}),
        ...(nextAllowedPools !== undefined && previousAllowedPools.length > 0 ? { previousAllowedPools } : {}),
      },
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: deps.operatorDeviceTurn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        scope: "project",
        projectId: targetProject.id,
        poolId: primaryPool.id,
        poolName: primaryPool.name,
        payerSummary,
        ...(nextDefaultPoolId !== undefined ? { defaultPoolId: nextDefaultPoolId } : {}),
        ...(nextAllowedPools !== undefined ? { allowedPools: nextAllowedPools } : {}),
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      scope: "project",
      projectId: targetProject.id,
      ...(targetProject.name ? { projectName: targetProject.name } : {}),
      poolId: primaryPool.id,
      poolName: primaryPool.name,
      payerSummary,
      ...(nextDefaultPoolId !== undefined ? { defaultPoolId: nextDefaultPoolId } : {}),
      ...(nextAllowedPools !== undefined ? { allowedPools: nextAllowedPools } : {}),
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  if (scope === "agent" && "poolId" in params && (params.poolId === null || params.poolId === "")) {
    const unassignDenial = resolveRoutingWriteDenial({
      sessionKey,
      agentId: requesterAgentId,
      runId: deps.runId,
      operatorDeviceTurn: deps.operatorDeviceTurn,
    });
    if (unassignDenial) {
      return err(
        "operator_only",
        `Refused: unassigning an agent's account pool can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(unassignDenial)}. Nothing was changed.`,
      );
    }
    // The id the pool binding is keyed by, so the binding, the projects and the card are all about one agent.
    const targetAgentId = normalizeAgentId(
      typeof params.agentId === "string" && params.agentId.trim() ? params.agentId : requesterAgentId,
    );
    const fallback = resolveAgentUnassignFallback(targetAgentId);
    if (!fallback.ok) {
      return err(fallback.code, fallback.message, {
        scope: "agent",
        agentId: targetAgentId,
        agentName: fallback.agentName,
        projectNames: fallback.projectNames,
        projectPoolNames: fallback.projectPoolNames,
      });
    }
    const binding = readAgentPoolStrict(targetAgentId);
    if (binding.status === "unavailable") {
      return err(
        POOL_CHECK_FAILED,
        `Arc couldn't read ${fallback.agentName}'s account pool, so it wasn't unassigned. Try again in a moment.`,
      );
    }
    const currentPoolId = binding.status === "present" ? binding.poolId : undefined;
    const currentPool = (currentPoolId ? resolvePoolSummary(currentPoolId, readPool) : undefined) ??
      resolvePoolSummary(DEFAULT_ACCOUNT_POOL_ID, readPool) ?? {
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [],
        strategy: { kind: "inherit" as const },
      };
    const cardPoolId = currentPoolId ?? currentPool.id;
    const cardPoolName =
      currentPoolId && currentPool.id === currentPoolId ? currentPool.name : (currentPoolId ?? currentPool.name);
    const payerSummary =
      currentPoolId && currentPool.id === currentPoolId
        ? describePoolPayer(currentPool)
        : currentPoolId
          ? `${currentPoolId} (${currentPoolId})`
          : describePoolPayer(currentPool);
    const change = {
      kind: "pool-assign" as const,
      poolId: cardPoolId,
      poolName: cardPoolName,
      payerSummary,
      targetKind: "agent-unassign" as const,
      targetId: targetAgentId,
      coversChildren: true,
      agentName: fallback.agentName,
      nextPools: fallback.nextPools,
      ...(currentPoolId ? { previousPoolId: currentPoolId } : {}),
    };
    const defaultWords = describePoolAssignChangeAsked(change);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `${defaultWords.charAt(0).toUpperCase()}${defaultWords.slice(1)}.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change,
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: deps.operatorDeviceTurn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        scope: "agent",
        agentId: targetAgentId,
        poolId: null,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      scope: "agent",
      agentId: targetAgentId,
      agentName: fallback.agentName,
      poolId: null,
      nextPools: fallback.nextPools,
      ...(currentPoolId ? { previousPoolId: currentPoolId } : {}),
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  const rawPoolId = typeof params.poolId === "string" ? params.poolId.trim() : "";
  if (!rawPoolId) {
    return err("invalid_params", "assign_pool needs poolId: the target account pool id (or 'default').");
  }
  let normalizedPoolId: string;
  try {
    normalizedPoolId = normalizeAccountPoolId(rawPoolId);
  } catch {
    return err("invalid_params", `Invalid poolId: "${rawPoolId}".`);
  }

  const targetAgentId =
    scope === "agent"
      ? typeof params.agentId === "string" && params.agentId.trim()
        ? params.agentId.trim()
        : requesterAgentId
      : requesterAgentId;
  if (scope === "session" && !sessionKey) {
    return err("no_session", "No calling session to assign a pool to; pass scope='agent' or scope='project' instead.");
  }

  const targetPool = resolvePoolSummary(normalizedPoolId, readPool);
  if (!targetPool) {
    return err("not_found", `Account pool "${normalizedPoolId}" does not exist. Use action='pools' to list pools.`);
  }

  const decision = checkCrossPayerPoolAccess({
    requestedPool: targetPool,
    project,
  });

  // Agent-level pool bindings (`agent_pools`) are global across projects and take precedence
  // over `project.defaultPoolId` (Tier 3 > Tier 4), so agents always require operator confirmation
  // via a `pool-assign` card rather than silently mutating global agent bindings over loopback.
  if (scope === "agent" || !decision.allowed) {
    const payerSummary = !decision.allowed ? decision.payerSummary : describePoolPayer(targetPool);
    const coversChildren = params.coversChildren !== false;
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : scope === "agent"
          ? `Set default account pool for agent ${targetAgentId} to ${decision.requestedPoolName} (${payerSummary}).`
          : `Use account pool ${decision.requestedPoolName} (${payerSummary}) for this work.`;
    const ask = deps.askAccess ?? askForAccess;
    const asked: AskForAccessResult = await ask({
      requesterId: requesterAgentId,
      change: {
        kind: "pool-assign",
        poolId: decision.requestedPoolId,
        poolName: decision.requestedPoolName,
        payerSummary,
        targetKind: scope,
        targetId: scope === "session" ? sessionKey : targetAgentId,
        coversChildren,
        ...(project?.id ? { projectId: project.id } : {}),
        ...(project?.name ? { projectName: project.name } : {}),
      },
      reason,
      sessionKey: sessionKey || undefined,
      operatorDeviceTurn: deps.operatorDeviceTurn,
    });
    if (!asked.ok) {
      return err("confirmation_refused", asked.message, {
        requiresConfirmation: true,
        poolId: decision.requestedPoolId,
        poolName: decision.requestedPoolName,
        payerSummary,
        allowedPools: decision.allowedPools,
      });
    }
    return {
      status: "pending",
      requiresConfirmation: true,
      requestId: asked.requestId,
      question: asked.question,
      poolId: decision.requestedPoolId,
      poolName: decision.requestedPoolName,
      payerSummary,
      coversChildren,
      allowedPools: decision.allowedPools,
      message: asked.message,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    };
  }

  const sessionWriteDenial = resolveRoutingWriteDenial({
    sessionKey,
    agentId: requesterAgentId,
    runId: deps.runId,
    operatorDeviceTurn: deps.operatorDeviceTurn,
  });
  if (sessionWriteDenial) {
    return err(
      "operator_only",
      `Refused: assigning an account pool can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(sessionWriteDenial)}. Nothing was changed.`,
    );
  }

  await rpc("sessions.patch", {
    key: sessionKey,
    poolId: decision.requestedPoolId,
    poolAssignedBy: "agent",
    initiatedBy: "agent",
  });
  return ok({
    scope: "session",
    sessionKey,
    poolId: decision.requestedPoolId,
    poolName: decision.requestedPoolName,
    note: `This session now runs in pool "${decision.requestedPoolName}" (within project allowedPools).`,
  });
}
