/**
 * The `pool-assign` permission request: an agent asks to use or assign an
 * account pool outside its project's `allowedPools` (D-1203; plan
 * 03-pools-and-harnesses.md §2), bind an agent's default pool, or set a
 * project's default/allowed pools, a pool's placement strategy, or the
 * install's placement stop (`targetKind: "placement-stop"`, D-1217: how much is
 * left on an account when it takes no new session).
 *
 * Crossing a company/payer boundary is never silent and never flat-refuses a
 * trusted agent: the operator sees one clear confirmation card naming each
 * requested pool, who pays, and what scope approval covers. Approving applies
 * the pool assignment as the operator's choice; denying or letting it expire
 * changes nothing.
 */

import { normalizePoolAllowedHarnessesList, type PoolHarnessId } from "./harnesses/pool-harnesses.js";
import { isMachineSignInHome, parseMachineSignInRef } from "./machine-sign-in.js";
import { DEFAULT_PLACEMENT_STOP_PERCENT_LEFT, normalizePlacementStopPercentLeft } from "./placement-stop.js";
import { isRoutingKind, ROUTING_KIND_LABELS, type RoutingKind } from "./routing-kinds.js";

const DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
/** A `placement-stop` card is about the whole install: its target, and the pool it names, are fixed. */
export const PLACEMENT_STOP_TARGET_ID = "install";
export const PLACEMENT_STOP_POOL_ID = "default";
const POOL_ASSIGN_PLACEMENTS = ["spread", "fill", "reserve", "soonest-refill"] as const;
export type PoolAssignPlacement = (typeof POOL_ASSIGN_PLACEMENTS)[number];
export type PoolAssignAllowedHarness = PoolHarnessId;
export type PoolAssignStrategy =
  | { kind: "inherit" }
  | { kind: "profile"; profileId: string }
  | { kind: "auto"; models?: string[] };

/** One pool an agent's work pays from once its own pool is unassigned. */
export type PoolAssignNextPool = {
  /** Absent when the agent's harness pays from its own accounts, outside any pool. */
  poolId?: string;
  poolName: string;
  payerSummary: string;
  /** Names of the agent's projects whose work moves to this pool. */
  projects: string[];
  /** Which of a harness agent's chats it pays for, where the two kinds differ; absent for all of them. */
  chats?: PoolAssignNextPoolChats;
};

export type PoolAssignNextPoolChats = "harness" | "arc";

const NEXT_POOL_CHATS_WORDS: Record<PoolAssignNextPoolChats, string> = {
  harness: " for chats on a coding harness",
  arc: " for chats and tasks on Arc",
};

/** Display facts resolved at raise time for each machine sign-in being added to a pool. */
export type PoolAssignAddedSignInSummary = {
  profileId: string;
  /** Operator-authored display name for the sign-in when set (display only, never used for comparison). */
  displayName?: string;
  /** Human display name of the harness (e.g. "Antigravity CLI"). */
  harnessName: string;
  /** Paired computer's display name (or node id fallback). */
  computerName: string;
  /** Sign-in home folder name when set; absent means default home. */
  home?: string;
  /** Account last seen signed in there, if known. */
  account?: string;
  /** Other pools that already reference this sign-in, each with its payer summary. */
  otherPools?: string[];
  /** Project names where harness agents currently use this sign-in. */
  usedByProjects?: string[];
  /** Derived projects outside the projects the target pool serves (omitted when the pool serves no project). */
  otherProjectsWarning?: string[];
};

export type PoolAssignRequestChange = {
  kind: "pool-assign";
  /** Requested pool ID (normalized slug). */
  poolId: string;
  /** Human display name of the requested pool (e.g. "Client X", "Default Pool"). */
  poolName: string;
  /** Plain-word summary of who pays for this pool. */
  payerSummary: string;
  /**
   * Whether the assignment targets a session/task, a newly spawned teammate, an agent default (assign or unassign),
   * a project, a pool's placement strategy, the install's placement stop (`auth.placement.stopPercentLeft`, every
   * pool), a pool's harness sign-in references, a pool's allowed harnesses list, or pool lifecycle create/update/delete.
   */
  targetKind:
    | "session"
    | "spawn"
    | "agent"
    | "agent-unassign"
    | "project"
    | "placement"
    | "placement-stop"
    | "harness-sign-ins"
    | "allowed-harnesses"
    | "pool-create"
    | "pool-update"
    | "pool-delete";
  /**
   * Session key (`session`), requesting parent session key (`spawn`), agent ID (`agent`, `agent-unassign`), project
   * ID (`project`), pool ID (`placement`, `harness-sign-ins`, `allowed-harnesses`, `pool-create`, `pool-update`,
   * `pool-delete`), or `install` (`placement-stop`).
   */
  targetId: string;
  /** Whether approval covers this task and its delegated children. */
  coversChildren: boolean;
  /** Agent-unassign scope only: the pool ID previously bound to this agent, if any. */
  previousPoolId?: string;
  /** Agent-unassign scope only: plain display name of the agent being unassigned. */
  agentName?: string;
  /** Agent-unassign scope only: every pool the agent's work pays from next, with its projects (checked on approve). */
  nextPools?: PoolAssignNextPool[];
  /** Pool-update scope only: the pool's new display name. */
  nextPoolName?: string;
  /** Pool-update scope only, required there: the pool's revision at ask time (`null` if unreadable). */
  expectedRevision?: string | null;
  /** Pool-create / pool-update: the account profile IDs written, in order. Pool-delete: the accounts in the pool (checked on approve). */
  accountOrder?: string[];
  /** Pool-update scope only: account profile IDs before this update (for card diff copy). */
  previousAccountOrder?: string[];
  /** Pool-update scope only: the accounts that can bill which the new order moves ahead of ones that cannot. */
  billsFirst?: string[];
  /** Pool-update scope only: the accounts added that can bill. */
  billsAdded?: string[];
  /** Pool-update scope only: the accounts that can bill which stay when one of their provider that cannot is taken out. */
  billsStay?: string[];
  /** Pool-update scope only: the name of each account in either order as the Accounts page gives it, by id. */
  accountNames?: Record<string, string>;
  /** Pool-create / pool-update scope only: the other pools an account being added is already in, by account id. */
  accountOtherPools?: Record<string, string[]>;
  /** Pool-create / pool-update scope only: per-pool disabled routing kinds (`null` clears all on update). */
  disabledKinds?: Partial<Record<RoutingKind, true>> | null;
  /** Pool-update scope only: the kinds disabled before, required with `disabledKinds`, which replaces them all. */
  previousDisabledKinds?: Partial<Record<RoutingKind, true>> | null;
  /** Pool-create / pool-update scope only: pool model-selection strategy. */
  strategy?: PoolAssignStrategy;
  /** Pool-update scope only: project display names referencing this pool. */
  affectedProjects?: string[];
  /** Pool-update scope only: agent IDs bound to this pool. */
  affectedAgents?: string[];
  /** Pool-update scope only: live API key count bound to this pool. */
  boundApiKeyCount?: number;
  /** Placement scope only: explicit per-pool placement override (`null` clears to inherit the install setting). */
  placement?: PoolAssignPlacement | null;
  /** Placement-stop scope only: percent left (0-50) at which an account takes no new session; `null` clears to the default. */
  stopPercentLeft?: number | null;
  /** Harness-sign-ins scope only: ordered machine sign-in account ids (`null` clears all references without disconnecting). */
  harnessSignInRefs?: string[] | null;
  /** Harness-sign-ins / pool-delete scope: stored sign-in refs at ask time (`null` when none); checked on approve. */
  previousHarnessSignInRefs?: string[] | null;
  /** Harness-sign-ins / pool-delete scope: true when stored sign-in refs had a read error at ask time. */
  previousHarnessSignInRefsInvalid?: true;
  /** Harness-sign-ins scope only: resolved display facts for each sign-in being added. */
  addedHarnessSignIns?: PoolAssignAddedSignInSummary[];
  /** Harness-sign-ins / pool-delete scope: short human labels for sign-ins being removed (keyed by profileId). */
  removedHarnessSignInLabels?: Record<string, string>;
  /** Harness-sign-ins scope only: true when the target pool serves no project at all. */
  poolServesNoProject?: true;
  /** Allowed-harnesses scope only: exact non-empty list of permitted harness ids (`null` resets to all compatible). */
  allowedHarnesses?: PoolAssignAllowedHarness[] | null;
  /** Allowed-harnesses scope only: stored allowed harnesses at ask time (`null` for all compatible); checked on approve. */
  previousAllowedHarnesses?: PoolAssignAllowedHarness[] | null;
  /** Allowed-harnesses scope only: true when stored allowed harnesses were unreadable/invalid at ask time. */
  previousAllowedHarnessesInvalid?: true;
  /** Project ID where the cross-payer ask originated (or target project ID for `targetKind === "project"`). */
  projectId?: string;
  /** Project display name (optional). */
  projectName?: string;
  /** Project scope only: explicit `defaultPoolId` to write (`null` clears it: chats use the first allowed pool, or Default Pool with no list). */
  defaultPoolId?: string | null;
  /** Project scope only: explicit `allowedPools` to write (`null` clears it: only `defaultPoolId` is allowed, or Default Pool without one). */
  allowedPools?: string[] | null;
  /** Project scope only: pool display names at ask time for card copy and stale checks. */
  allowedPoolNames?: Record<string, string>;
  /** Project scope only: per-pool payer summaries at ask time so multi-pool cards name every payer. */
  allowedPoolPayers?: Record<string, string>;
  /** Project scope only: effective allowed pool IDs before this change (shown on the card as from -> to). */
  previousAllowedPools?: string[];
};

const POOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/u;
const TARGET_ID_PATTERN = /^[^\s]{1,255}$/u;
const CONTROL_CHARS_PATTERN = /\p{Cc}/u;
const CARD_LIST_MAX_ITEMS = 5;
const MAX_DISPLAY_LIST_ENTRIES = 50;
const MAX_ACCOUNT_ORDER_ENTRIES = 200;

function normalizeAccountOrderList(
  raw: unknown,
  fieldName: string,
): { ok: true; list: string[] | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, list: undefined };
  }
  if (!Array.isArray(raw) || raw.length > MAX_ACCOUNT_ORDER_ENTRIES) {
    return {
      ok: false,
      reason: `${fieldName} must be an array of at most ${MAX_ACCOUNT_ORDER_ENTRIES} account profile IDs`,
    };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const parsed = displayLine(item, 160);
    if (!parsed) {
      return { ok: false, reason: `${fieldName} entries must be non-empty single-line profile IDs` };
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      out.push(parsed);
    }
  }
  return { ok: true, list: out };
}

function normalizeAccountOtherPools(
  raw: unknown,
): { ok: true; map: Record<string, string[]> | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, map: undefined };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "accountOtherPools must be a map of account profile ID to pool names" };
  }
  const entries: Array<[string, string[]]> = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const profileId = displayLine(key, 160);
    const pools = normalizeDisplayStringList(value, 160, "accountOtherPools");
    if (!profileId || !pools.ok || !pools.list) {
      return { ok: false, reason: "accountOtherPools entries must map an account profile ID to pool names" };
    }
    entries.push([profileId, pools.list]);
  }
  return { ok: true, map: entries.length > 0 ? Object.fromEntries(entries) : undefined };
}

const MAX_NEXT_POOLS = 100;

function normalizeNextPools(raw: unknown): { ok: true; list: PoolAssignNextPool[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_NEXT_POOLS) {
    return { ok: false, reason: "agent-unassign requires nextPools (every pool the agent will use next)" };
  }
  const list: PoolAssignNextPool[] = [];
  for (const item of raw as unknown[]) {
    const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const poolId = entry.poolId === undefined ? undefined : normalizePoolId(entry.poolId);
    const poolName = line(entry.poolName, 120);
    const payerSummary = line(entry.payerSummary, 160);
    const projects = normalizeDisplayStringList(entry.projects, 120, "nextPools projects");
    if (!projects.ok) {
      return projects;
    }
    if ((entry.poolId !== undefined && !poolId) || !poolName || !payerSummary || !projects.list?.length) {
      return { ok: false, reason: "nextPools entries need a pool name, who pays and the projects it is for" };
    }
    const { chats } = entry;
    if (chats !== undefined && chats !== "harness" && chats !== "arc") {
      return { ok: false, reason: 'nextPools chats must be "harness" or "arc"' };
    }
    list.push({
      ...(poolId ? { poolId } : {}),
      poolName,
      payerSummary,
      projects: projects.list,
      ...(chats ? { chats } : {}),
    });
  }
  return { ok: true, list };
}

function normalizeDisabledKindsField(
  raw: unknown,
  allowNull: boolean,
): { ok: true; value: Partial<Record<RoutingKind, true>> | null | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (raw === null) {
    if (allowNull) {
      return { ok: true, value: null };
    }
    return { ok: false, reason: "disabledKinds must be an object mapping routing kinds to true" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "disabledKinds must be an object mapping routing kinds to true" };
  }
  const out: Partial<Record<RoutingKind, true>> = {};
  let count = 0;
  for (const [key, flag] of Object.entries(raw as Record<string, unknown>)) {
    if (!isRoutingKind(key)) {
      return { ok: false, reason: `disabledKinds contains unknown routing kind "${key}"` };
    }
    if (flag === true) {
      out[key] = true;
      count += 1;
    } else if (flag !== false && flag !== undefined) {
      return { ok: false, reason: "disabledKinds values must be booleans" };
    }
  }
  return { ok: true, value: count > 0 ? out : allowNull ? null : undefined };
}

function normalizePoolStrategyField(
  raw: unknown,
): { ok: true; strategy: PoolAssignStrategy | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, strategy: undefined };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "strategy must be an object with kind 'inherit', 'profile', or 'auto'" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "inherit") {
    return { ok: true, strategy: { kind: "inherit" } };
  }
  if (obj.kind === "profile") {
    const profileId = displayLine(obj.profileId, 160);
    if (!profileId) {
      return { ok: false, reason: "strategy.profileId must be a non-empty single-line profile ID" };
    }
    return { ok: true, strategy: { kind: "profile", profileId } };
  }
  if (obj.kind === "auto") {
    if (obj.models === undefined) {
      return { ok: true, strategy: { kind: "auto" } };
    }
    const parsedModels = normalizeAccountOrderList(obj.models, "strategy.models");
    if (!parsedModels.ok) {
      return parsedModels;
    }
    return {
      ok: true,
      strategy:
        parsedModels.list && parsedModels.list.length > 0
          ? { kind: "auto", models: parsedModels.list }
          : { kind: "auto" },
    };
  }
  return { ok: false, reason: "strategy.kind must be 'inherit', 'profile', or 'auto'" };
}

function normalizeNonNegativeInt(
  raw: unknown,
  fieldName: string,
): { ok: true; value: number | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 100_000) {
    return { ok: false, reason: `${fieldName} must be a non-negative integer` };
  }
  return { ok: true, value: raw };
}

function line(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !/[\r\n]/u.test(text) ? text : undefined;
}

function displayLine(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !CONTROL_CHARS_PATTERN.test(text) ? text : undefined;
}

function normalizeDisplayStringList(
  raw: unknown,
  maxLen: number,
  fieldName: string,
): { ok: true; list: string[] | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, list: undefined };
  }
  if (!Array.isArray(raw) || raw.length > MAX_DISPLAY_LIST_ENTRIES) {
    return {
      ok: false,
      reason: `${fieldName} must be an array of at most ${MAX_DISPLAY_LIST_ENTRIES} short single-line strings`,
    };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const parsed = displayLine(item, maxLen);
    if (!parsed) {
      return { ok: false, reason: `${fieldName} entries must be short single-line text without control characters` };
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      out.push(parsed);
    }
  }
  return { ok: true, list: out.length > 0 ? out : undefined };
}

function normalizeAddedHarnessSignIns(
  raw: unknown,
): { ok: true; list: PoolAssignAddedSignInSummary[] | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, list: undefined };
  }
  if (!Array.isArray(raw) || raw.length > MAX_DISPLAY_LIST_ENTRIES) {
    return {
      ok: false,
      reason: `addedHarnessSignIns must be an array of at most ${MAX_DISPLAY_LIST_ENTRIES} sign-in summaries`,
    };
  }
  const out: PoolAssignAddedSignInSummary[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, reason: "addedHarnessSignIns entries must be objects" };
    }
    const obj = entry as Record<string, unknown>;
    const parsedRef = parseMachineSignInRef(obj.profileId, { requireRegisteredProvider: false });
    if (!parsedRef) {
      return { ok: false, reason: "addedHarnessSignIns.profileId must be a valid machine sign-in account id" };
    }
    const harnessName = displayLine(obj.harnessName, 64);
    if (!harnessName) {
      return { ok: false, reason: "addedHarnessSignIns.harnessName must be short single-line text" };
    }
    const computerName = displayLine(obj.computerName, 80);
    if (!computerName) {
      return { ok: false, reason: "addedHarnessSignIns.computerName must be short single-line text" };
    }
    let displayName: string | undefined;
    if (obj.displayName !== undefined) {
      displayName = displayLine(obj.displayName, 64);
      if (!displayName) {
        return {
          ok: false,
          reason: "addedHarnessSignIns.displayName must be short single-line text without control characters",
        };
      }
    }
    let home: string | undefined;
    if (obj.home !== undefined) {
      if (!isMachineSignInHome(obj.home)) {
        return { ok: false, reason: "addedHarnessSignIns.home must be a valid sign-in home name" };
      }
      home = obj.home;
    }
    let account: string | undefined;
    if (obj.account !== undefined) {
      account = displayLine(obj.account, 120);
      if (!account) {
        return {
          ok: false,
          reason: "addedHarnessSignIns.account must be short single-line text without control characters",
        };
      }
    }
    const otherPools = normalizeDisplayStringList(obj.otherPools, 200, "addedHarnessSignIns.otherPools");
    if (!otherPools.ok) {
      return otherPools;
    }
    const usedByProjects = normalizeDisplayStringList(obj.usedByProjects, 120, "addedHarnessSignIns.usedByProjects");
    if (!usedByProjects.ok) {
      return usedByProjects;
    }
    const otherProjectsWarning = normalizeDisplayStringList(
      obj.otherProjectsWarning,
      120,
      "addedHarnessSignIns.otherProjectsWarning",
    );
    if (!otherProjectsWarning.ok) {
      return otherProjectsWarning;
    }
    if (!seen.has(parsedRef.profileId)) {
      seen.add(parsedRef.profileId);
      out.push({
        profileId: parsedRef.profileId,
        ...(displayName ? { displayName } : {}),
        harnessName,
        computerName,
        ...(home ? { home } : {}),
        ...(account ? { account } : {}),
        ...(otherPools.list ? { otherPools: otherPools.list } : {}),
        ...(usedByProjects.list ? { usedByProjects: usedByProjects.list } : {}),
        ...(otherProjectsWarning.list ? { otherProjectsWarning: otherProjectsWarning.list } : {}),
      });
    }
  }
  return { ok: true, list: out.length > 0 ? out : undefined };
}

function normalizeRemovedSignInLabels(
  raw: unknown,
): { ok: true; map: Record<string, string> | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, map: undefined };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "removedHarnessSignInLabels must be a map of sign-in id to short text" };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_DISPLAY_LIST_ENTRIES) {
    return {
      ok: false,
      reason: `removedHarnessSignInLabels may have at most ${MAX_DISPLAY_LIST_ENTRIES} entries`,
    };
  }
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    const parsedKey = parseMachineSignInRef(key, { requireRegisteredProvider: false });
    const parsedVal = displayLine(value, 160);
    if (!parsedKey || !parsedVal) {
      return {
        ok: false,
        reason: "removedHarnessSignInLabels entries must map valid sign-in ids to short single-line text",
      };
    }
    out[parsedKey.profileId] = parsedVal;
  }
  return { ok: true, map: Object.keys(out).length > 0 ? out : undefined };
}

function normalizePoolId(raw: unknown): string | undefined {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return value && POOL_ID_PATTERN.test(value) ? value : undefined;
}

function normalizePoolStringMap(
  raw: unknown,
  maxLen: number,
  fieldName: string,
): { ok: true; map: Record<string, string> | undefined } | { ok: false; reason: string } {
  if (raw === undefined) {
    return { ok: true, map: undefined };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `${fieldName} must be a map of pool id to short text` };
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsedKey = normalizePoolId(key);
    const parsedVal = line(value, maxLen);
    if (!parsedKey || !parsedVal) {
      return { ok: false, reason: `${fieldName} entries must map valid pool ids to short single-line text` };
    }
    out[parsedKey] = parsedVal;
  }
  return { ok: true, map: Object.keys(out).length > 0 ? out : undefined };
}

/** Validate and normalize a `pool-assign` request change at the boundary. */
export function normalizePoolAssignRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: PoolAssignRequestChange } | { ok: false; reason: string } {
  const poolId = normalizePoolId(raw.poolId);
  if (!poolId) {
    return { ok: false, reason: "poolId must be a valid account pool id" };
  }
  const poolName = line(raw.poolName, 120);
  if (!poolName) {
    return { ok: false, reason: "poolName must be a short single-line name" };
  }
  const payerSummary = line(raw.payerSummary, 160);
  if (!payerSummary) {
    return { ok: false, reason: "payerSummary must describe who pays for the requested pool in one line" };
  }
  const targetKind =
    raw.targetKind === "session" ||
    raw.targetKind === "spawn" ||
    raw.targetKind === "agent" ||
    raw.targetKind === "agent-unassign" ||
    raw.targetKind === "project" ||
    raw.targetKind === "placement" ||
    raw.targetKind === "placement-stop" ||
    raw.targetKind === "harness-sign-ins" ||
    raw.targetKind === "allowed-harnesses" ||
    raw.targetKind === "pool-create" ||
    raw.targetKind === "pool-update" ||
    raw.targetKind === "pool-delete"
      ? raw.targetKind
      : undefined;
  if (!targetKind) {
    return {
      ok: false,
      reason:
        'targetKind must be "session", "spawn", "agent", "agent-unassign", "project", "placement", "placement-stop", "harness-sign-ins", "allowed-harnesses", "pool-create", "pool-update", or "pool-delete"',
    };
  }
  const targetId = typeof raw.targetId === "string" ? raw.targetId.trim() : "";
  if (!targetId || !TARGET_ID_PATTERN.test(targetId)) {
    return { ok: false, reason: "targetId must be a non-empty session key, agent id, or project id" };
  }
  if (typeof raw.coversChildren !== "boolean") {
    return { ok: false, reason: "coversChildren must be a boolean saying whether approval covers child tasks" };
  }
  const projectId = raw.projectId !== undefined ? line(raw.projectId, 120) : undefined;
  if (raw.projectId !== undefined && !projectId) {
    return { ok: false, reason: "projectId must be a short single-line id" };
  }
  const projectName = raw.projectName !== undefined ? line(raw.projectName, 120) : undefined;
  if (raw.projectName !== undefined && !projectName) {
    return { ok: false, reason: "projectName must be a short single-line name" };
  }

  let defaultPoolId: string | null | undefined;
  let allowedPools: string[] | null | undefined;
  let allowedPoolNames: Record<string, string> | undefined;
  let allowedPoolPayers: Record<string, string> | undefined;
  let previousAllowedPools: string[] | undefined;
  let placement: PoolAssignPlacement | null | undefined;
  let stopPercentLeft: number | null | undefined;
  let harnessSignInRefs: string[] | null | undefined;
  let previousHarnessSignInRefs: string[] | null | undefined;
  let previousHarnessSignInRefsInvalid: true | undefined;
  let addedHarnessSignIns: PoolAssignAddedSignInSummary[] | undefined;
  let removedHarnessSignInLabels: Record<string, string> | undefined;
  let poolServesNoProject: true | undefined;
  let allowedHarnesses: PoolAssignAllowedHarness[] | null | undefined;
  let previousAllowedHarnesses: PoolAssignAllowedHarness[] | null | undefined;
  let previousAllowedHarnessesInvalid: true | undefined;
  let previousPoolId: string | undefined;
  let agentName: string | undefined;
  let nextPools: PoolAssignNextPool[] | undefined;
  let expectedRevision: string | null | undefined;
  let nextPoolName: string | undefined;
  let accountOrder: string[] | undefined;
  let previousAccountOrder: string[] | undefined;
  let accountOtherPools: Record<string, string[]> | undefined;
  let disabledKinds: Partial<Record<RoutingKind, true>> | null | undefined;
  let previousDisabledKinds: Partial<Record<RoutingKind, true>> | null | undefined;
  let strategy: PoolAssignStrategy | undefined;
  let affectedProjects: string[] | undefined;
  let affectedAgents: string[] | undefined;
  let boundApiKeyCount: number | undefined;

  if (targetKind === "agent-unassign") {
    if (raw.previousPoolId !== undefined) {
      const parsedPrev = normalizePoolId(raw.previousPoolId);
      if (!parsedPrev) {
        return { ok: false, reason: "previousPoolId must be a valid account pool id" };
      }
      previousPoolId = parsedPrev;
    }
    if (raw.agentName !== undefined) {
      const parsedAgentName = displayLine(raw.agentName, 120);
      if (!parsedAgentName) {
        return { ok: false, reason: "agentName must be short single-line text" };
      }
      agentName = parsedAgentName;
    }
    const parsedNextPools = normalizeNextPools(raw.nextPools);
    if (!parsedNextPools.ok) {
      return parsedNextPools;
    }
    nextPools = parsedNextPools.list;
  }

  if (targetKind === "pool-create" || targetKind === "pool-update") {
    const parsedOtherPools = normalizeAccountOtherPools(raw.accountOtherPools);
    if (!parsedOtherPools.ok) {
      return parsedOtherPools;
    }
    accountOtherPools = parsedOtherPools.map;
  }

  if (targetKind === "pool-create") {
    if (poolId === PLACEMENT_STOP_POOL_ID) {
      return { ok: false, reason: "pool-create cannot create the built-in default pool" };
    }
    if (targetId.toLowerCase() !== poolId) {
      return { ok: false, reason: "targetId must match poolId on a pool-create pool-assign request" };
    }
    const parsedOrder = normalizeAccountOrderList(raw.accountOrder, "accountOrder");
    if (!parsedOrder.ok) {
      return parsedOrder;
    }
    accountOrder = parsedOrder.list;

    const parsedDisabled = normalizeDisabledKindsField(raw.disabledKinds, false);
    if (!parsedDisabled.ok) {
      return parsedDisabled;
    }
    disabledKinds = parsedDisabled.value;

    const parsedStrategy = normalizePoolStrategyField(raw.strategy);
    if (!parsedStrategy.ok) {
      return parsedStrategy;
    }
    strategy = parsedStrategy.strategy;

    if ("placement" in raw && raw.placement !== undefined) {
      if (raw.placement === null) {
        placement = null;
      } else if (
        typeof raw.placement === "string" &&
        (POOL_ASSIGN_PLACEMENTS as readonly string[]).includes(raw.placement.trim().toLowerCase())
      ) {
        placement = raw.placement.trim().toLowerCase() as PoolAssignPlacement;
      } else {
        return { ok: false, reason: 'placement must be "spread", "fill", "reserve", "soonest-refill", or null' };
      }
    }

    if ("harnessSignInRefs" in raw && raw.harnessSignInRefs !== undefined) {
      if (raw.harnessSignInRefs === null) {
        harnessSignInRefs = null;
      } else if (!Array.isArray(raw.harnessSignInRefs)) {
        return { ok: false, reason: "harnessSignInRefs must be an array of machine sign-in account ids or null" };
      } else {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of raw.harnessSignInRefs) {
          const parsed = parseMachineSignInRef(item);
          if (!parsed) {
            return {
              ok: false,
              reason:
                "harnessSignInRefs entries must be valid machine sign-in account ids (<provider>:<nodeId>[~<home>])",
            };
          }
          if (!seen.has(parsed.profileId)) {
            seen.add(parsed.profileId);
            out.push(parsed.profileId);
          }
        }
        harnessSignInRefs = out;
      }
    }
    const parsedAdded = normalizeAddedHarnessSignIns(raw.addedHarnessSignIns);
    if (!parsedAdded.ok) {
      return parsedAdded;
    }
    addedHarnessSignIns = parsedAdded.list;

    if ("allowedHarnesses" in raw && raw.allowedHarnesses !== undefined) {
      if (raw.allowedHarnesses === null) {
        allowedHarnesses = null;
      } else {
        const normalized = normalizePoolAllowedHarnessesList(raw.allowedHarnesses);
        if (!normalized.ok) {
          return { ok: false, reason: `allowedHarnesses: ${normalized.reason}` };
        }
        allowedHarnesses = normalized.harnesses;
      }
    }
  }

  if (targetKind === "pool-update") {
    if (targetId.toLowerCase() !== poolId) {
      return { ok: false, reason: "targetId must match poolId on a pool-update pool-assign request" };
    }
    if (raw.expectedRevision === null) {
      expectedRevision = null;
    } else {
      const rev = line(raw.expectedRevision, 160);
      if (!rev) {
        return { ok: false, reason: "pool-update requires expectedRevision: a non-empty single-line string or null" };
      }
      expectedRevision = rev;
    }
    if (raw.nextPoolName !== undefined) {
      const parsedNextName = line(raw.nextPoolName, 120);
      if (!parsedNextName) {
        return { ok: false, reason: "nextPoolName must be a short single-line name" };
      }
      nextPoolName = parsedNextName;
    }
    const parsedOrder = normalizeAccountOrderList(raw.accountOrder, "accountOrder");
    if (!parsedOrder.ok) {
      return parsedOrder;
    }
    accountOrder = parsedOrder.list;

    const parsedPrevOrder = normalizeAccountOrderList(raw.previousAccountOrder, "previousAccountOrder");
    if (!parsedPrevOrder.ok) {
      return parsedPrevOrder;
    }
    previousAccountOrder = parsedPrevOrder.list;
    if (accountOrder !== undefined && previousAccountOrder === undefined) {
      return { ok: false, reason: "pool-update with accountOrder requires previousAccountOrder" };
    }

    const parsedDisabled = normalizeDisabledKindsField(raw.disabledKinds, true);
    if (!parsedDisabled.ok) {
      return parsedDisabled;
    }
    disabledKinds = parsedDisabled.value;
    const parsedPrevDisabled = normalizeDisabledKindsField(raw.previousDisabledKinds, true);
    if (!parsedPrevDisabled.ok) {
      return parsedPrevDisabled;
    }
    previousDisabledKinds = parsedPrevDisabled.value;
    if (disabledKinds !== undefined && previousDisabledKinds === undefined) {
      return { ok: false, reason: "pool-update with disabledKinds requires previousDisabledKinds" };
    }

    const parsedStrategy = normalizePoolStrategyField(raw.strategy);
    if (!parsedStrategy.ok) {
      return parsedStrategy;
    }
    strategy = parsedStrategy.strategy;

    if ("placement" in raw && raw.placement !== undefined) {
      if (raw.placement === null) {
        placement = null;
      } else if (
        typeof raw.placement === "string" &&
        (POOL_ASSIGN_PLACEMENTS as readonly string[]).includes(raw.placement.trim().toLowerCase())
      ) {
        placement = raw.placement.trim().toLowerCase() as PoolAssignPlacement;
      } else {
        return { ok: false, reason: 'placement must be "spread", "fill", "reserve", "soonest-refill", or null' };
      }
    }

    if (
      nextPoolName === undefined &&
      accountOrder === undefined &&
      disabledKinds === undefined &&
      strategy === undefined &&
      placement === undefined
    ) {
      return {
        ok: false,
        reason:
          "pool-update requires at least one change (nextPoolName, accountOrder, disabledKinds, strategy, or placement)",
      };
    }

    const parsedProjects = normalizeDisplayStringList(raw.affectedProjects, 120, "affectedProjects");
    if (!parsedProjects.ok) {
      return parsedProjects;
    }
    affectedProjects = parsedProjects.list;

    const parsedAgents = normalizeDisplayStringList(raw.affectedAgents, 120, "affectedAgents");
    if (!parsedAgents.ok) {
      return parsedAgents;
    }
    affectedAgents = parsedAgents.list;

    const parsedApiKeys = normalizeNonNegativeInt(raw.boundApiKeyCount, "boundApiKeyCount");
    if (!parsedApiKeys.ok) {
      return parsedApiKeys;
    }
    boundApiKeyCount = parsedApiKeys.value;
  }

  if (targetKind === "pool-delete") {
    if (poolId === PLACEMENT_STOP_POOL_ID) {
      return { ok: false, reason: "pool-delete cannot delete the built-in default pool" };
    }
    if (targetId.toLowerCase() !== poolId) {
      return { ok: false, reason: "targetId must match poolId on a pool-delete pool-assign request" };
    }
    const parsedOrder = normalizeAccountOrderList(raw.accountOrder, "accountOrder");
    if (!parsedOrder.ok) {
      return parsedOrder;
    }
    accountOrder = parsedOrder.list;
    if (raw.previousHarnessSignInRefs === undefined) {
      return { ok: false, reason: "pool-delete requires previousHarnessSignInRefs (the pool's sign-ins, or null)" };
    }
  }

  if (targetKind === "placement-stop") {
    if (targetId !== PLACEMENT_STOP_TARGET_ID || poolId !== PLACEMENT_STOP_POOL_ID) {
      return {
        ok: false,
        reason: `targetId must be "${PLACEMENT_STOP_TARGET_ID}" and poolId "${PLACEMENT_STOP_POOL_ID}" on a placement-stop pool-assign request`,
      };
    }
    if (raw.stopPercentLeft === null) {
      stopPercentLeft = null;
    } else {
      const parsed = normalizePlacementStopPercentLeft(raw.stopPercentLeft);
      if (parsed === undefined) {
        return { ok: false, reason: "stopPercentLeft must be a whole number from 0 to 50, or null for the default" };
      }
      stopPercentLeft = parsed;
    }
  }

  if (targetKind === "placement") {
    if (targetId.toLowerCase() !== poolId) {
      return { ok: false, reason: "targetId must match poolId on a placement pool-assign request" };
    }
    if (!("placement" in raw) || raw.placement === undefined) {
      return {
        ok: false,
        reason: 'placement pool-assign requires placement ("spread", "fill", "reserve", "soonest-refill", or null)',
      };
    }
    if (raw.placement === null) {
      placement = null;
    } else if (
      typeof raw.placement === "string" &&
      (POOL_ASSIGN_PLACEMENTS as readonly string[]).includes(raw.placement.trim().toLowerCase())
    ) {
      placement = raw.placement.trim().toLowerCase() as PoolAssignPlacement;
    } else {
      return { ok: false, reason: 'placement must be "spread", "fill", "reserve", "soonest-refill", or null' };
    }
  }

  if (targetKind === "harness-sign-ins" || targetKind === "pool-delete") {
    if ("previousHarnessSignInRefs" in raw && raw.previousHarnessSignInRefs !== undefined) {
      if (raw.previousHarnessSignInRefs === null) {
        previousHarnessSignInRefs = null;
      } else if (!Array.isArray(raw.previousHarnessSignInRefs)) {
        return {
          ok: false,
          reason: "previousHarnessSignInRefs must be an array of machine sign-in account ids or null",
        };
      } else {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of raw.previousHarnessSignInRefs) {
          const parsed = parseMachineSignInRef(item, { requireRegisteredProvider: false });
          if (!parsed) {
            return {
              ok: false,
              reason:
                "previousHarnessSignInRefs entries must be valid machine sign-in account ids (<provider>:<nodeId>[~<home>])",
            };
          }
          if (!seen.has(parsed.profileId)) {
            seen.add(parsed.profileId);
            out.push(parsed.profileId);
          }
        }
        previousHarnessSignInRefs = out;
      }
    }
    if ("previousHarnessSignInRefsInvalid" in raw && raw.previousHarnessSignInRefsInvalid !== undefined) {
      if (typeof raw.previousHarnessSignInRefsInvalid !== "boolean") {
        return { ok: false, reason: "previousHarnessSignInRefsInvalid must be a boolean" };
      }
      if (raw.previousHarnessSignInRefsInvalid) {
        previousHarnessSignInRefsInvalid = true;
      }
    }
    const parsedRemovedLabels = normalizeRemovedSignInLabels(raw.removedHarnessSignInLabels);
    if (!parsedRemovedLabels.ok) {
      return parsedRemovedLabels;
    }
    removedHarnessSignInLabels = parsedRemovedLabels.map;
  }

  if (targetKind === "harness-sign-ins") {
    if (targetId.toLowerCase() !== poolId) {
      return { ok: false, reason: "targetId must match poolId on a harness-sign-ins pool-assign request" };
    }
    if (!("harnessSignInRefs" in raw) || raw.harnessSignInRefs === undefined) {
      return {
        ok: false,
        reason:
          "harness-sign-ins pool-assign requires harnessSignInRefs (array of machine sign-in account ids, or null)",
      };
    }
    if (raw.harnessSignInRefs === null) {
      harnessSignInRefs = null;
    } else if (!Array.isArray(raw.harnessSignInRefs)) {
      return { ok: false, reason: "harnessSignInRefs must be an array of machine sign-in account ids or null" };
    } else {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of raw.harnessSignInRefs) {
        const parsed = parseMachineSignInRef(item);
        if (!parsed) {
          return {
            ok: false,
            reason:
              "harnessSignInRefs entries must be valid machine sign-in account ids (<provider>:<nodeId>[~<home>])",
          };
        }
        if (!seen.has(parsed.profileId)) {
          seen.add(parsed.profileId);
          out.push(parsed.profileId);
        }
      }
      harnessSignInRefs = out;
    }
    const parsedAdded = normalizeAddedHarnessSignIns(raw.addedHarnessSignIns);
    if (!parsedAdded.ok) {
      return parsedAdded;
    }
    addedHarnessSignIns = parsedAdded.list;

    if ("poolServesNoProject" in raw && raw.poolServesNoProject !== undefined) {
      if (typeof raw.poolServesNoProject !== "boolean") {
        return { ok: false, reason: "poolServesNoProject must be a boolean" };
      }
      if (raw.poolServesNoProject) {
        poolServesNoProject = true;
      }
    }
  }

  if (targetKind === "allowed-harnesses") {
    if (targetId.toLowerCase() !== poolId) {
      return { ok: false, reason: "targetId must match poolId on an allowed-harnesses pool-assign request" };
    }
    if (!("allowedHarnesses" in raw) || raw.allowedHarnesses === undefined) {
      return {
        ok: false,
        reason: "allowed-harnesses pool-assign requires allowedHarnesses (non-empty array of harness ids, or null)",
      };
    }
    if (raw.allowedHarnesses === null) {
      allowedHarnesses = null;
    } else {
      const normalized = normalizePoolAllowedHarnessesList(raw.allowedHarnesses);
      if (!normalized.ok) {
        return { ok: false, reason: `allowedHarnesses: ${normalized.reason}` };
      }
      allowedHarnesses = normalized.harnesses;
    }
    if ("previousAllowedHarnesses" in raw && raw.previousAllowedHarnesses !== undefined) {
      if (raw.previousAllowedHarnesses === null) {
        previousAllowedHarnesses = null;
      } else {
        const normalized = normalizePoolAllowedHarnessesList(raw.previousAllowedHarnesses);
        if (!normalized.ok) {
          return { ok: false, reason: `previousAllowedHarnesses: ${normalized.reason}` };
        }
        previousAllowedHarnesses = normalized.harnesses;
      }
    }
    if ("previousAllowedHarnessesInvalid" in raw && raw.previousAllowedHarnessesInvalid !== undefined) {
      if (typeof raw.previousAllowedHarnessesInvalid !== "boolean") {
        return { ok: false, reason: "previousAllowedHarnessesInvalid must be a boolean" };
      }
      if (raw.previousAllowedHarnessesInvalid) {
        previousAllowedHarnessesInvalid = true;
      }
    }
  }

  if (targetKind === "project") {
    if ("defaultPoolId" in raw && raw.defaultPoolId !== undefined) {
      if (raw.defaultPoolId === null) {
        defaultPoolId = null;
      } else {
        const parsed = normalizePoolId(raw.defaultPoolId);
        if (!parsed) {
          return { ok: false, reason: "defaultPoolId must be a valid account pool id or null" };
        }
        if (parsed !== poolId) {
          return { ok: false, reason: "defaultPoolId must match poolId on a project pool-assign request" };
        }
        defaultPoolId = parsed;
      }
    }

    if ("allowedPools" in raw && raw.allowedPools !== undefined) {
      if (raw.allowedPools === null) {
        allowedPools = null;
      } else if (!Array.isArray(raw.allowedPools)) {
        return { ok: false, reason: "allowedPools must be an array of pool ids or null" };
      } else {
        const deduped: string[] = [];
        for (const item of raw.allowedPools) {
          const parsed = normalizePoolId(item);
          if (!parsed) {
            return { ok: false, reason: "allowedPools must contain valid account pool ids" };
          }
          if (!deduped.includes(parsed)) {
            deduped.push(parsed);
          }
        }
        allowedPools = deduped.length > 0 ? deduped : null;
      }
    }

    if (defaultPoolId === undefined && allowedPools === undefined) {
      return { ok: false, reason: "project pool-assign requires defaultPoolId or allowedPools" };
    }

    const parsedNames = normalizePoolStringMap(raw.allowedPoolNames, 120, "allowedPoolNames");
    if (!parsedNames.ok) {
      return parsedNames;
    }
    allowedPoolNames = parsedNames.map;

    const parsedPayers = normalizePoolStringMap(raw.allowedPoolPayers, 160, "allowedPoolPayers");
    if (!parsedPayers.ok) {
      return parsedPayers;
    }
    allowedPoolPayers = parsedPayers.map;

    if (raw.previousAllowedPools !== undefined) {
      if (!Array.isArray(raw.previousAllowedPools)) {
        return { ok: false, reason: "previousAllowedPools must be an array of pool ids" };
      }
      const prev: string[] = [];
      for (const item of raw.previousAllowedPools) {
        const parsed = normalizePoolId(item);
        if (!parsed) {
          return { ok: false, reason: "previousAllowedPools must contain valid account pool ids" };
        }
        if (!prev.includes(parsed)) {
          prev.push(parsed);
        }
      }
      if (prev.length > 0) {
        previousAllowedPools = prev;
      }
    }
  }

  return {
    ok: true,
    change: {
      kind: "pool-assign",
      poolId,
      poolName,
      payerSummary,
      targetKind,
      targetId,
      coversChildren: raw.coversChildren,
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(defaultPoolId !== undefined ? { defaultPoolId } : {}),
      ...(allowedPools !== undefined ? { allowedPools } : {}),
      ...(allowedPoolNames ? { allowedPoolNames } : {}),
      ...(allowedPoolPayers ? { allowedPoolPayers } : {}),
      ...(previousAllowedPools ? { previousAllowedPools } : {}),
      ...(placement !== undefined ? { placement } : {}),
      ...(stopPercentLeft !== undefined ? { stopPercentLeft } : {}),
      ...(harnessSignInRefs !== undefined ? { harnessSignInRefs } : {}),
      ...(previousHarnessSignInRefs !== undefined ? { previousHarnessSignInRefs } : {}),
      ...(previousHarnessSignInRefsInvalid ? { previousHarnessSignInRefsInvalid: true } : {}),
      ...(addedHarnessSignIns ? { addedHarnessSignIns } : {}),
      ...(removedHarnessSignInLabels ? { removedHarnessSignInLabels } : {}),
      ...(poolServesNoProject ? { poolServesNoProject: true } : {}),
      ...(allowedHarnesses !== undefined ? { allowedHarnesses } : {}),
      ...(previousAllowedHarnesses !== undefined ? { previousAllowedHarnesses } : {}),
      ...(previousAllowedHarnessesInvalid ? { previousAllowedHarnessesInvalid: true } : {}),
      ...(previousPoolId ? { previousPoolId } : {}),
      ...(agentName ? { agentName } : {}),
      ...(nextPools ? { nextPools } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(nextPoolName ? { nextPoolName } : {}),
      ...(accountOrder !== undefined ? { accountOrder } : {}),
      ...(previousAccountOrder !== undefined ? { previousAccountOrder } : {}),
      ...accountFactsOf(raw, accountOrder, previousAccountOrder),
      ...(accountOtherPools ? { accountOtherPools } : {}),
      ...(disabledKinds !== undefined ? { disabledKinds } : {}),
      ...(previousDisabledKinds !== undefined ? { previousDisabledKinds } : {}),
      ...(strategy !== undefined ? { strategy } : {}),
      ...(affectedProjects ? { affectedProjects } : {}),
      ...(affectedAgents ? { affectedAgents } : {}),
      ...(boundApiKeyCount !== undefined ? { boundApiKeyCount } : {}),
    },
  };
}

function joinList(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function formatCappedList(items: readonly string[], limit = CARD_LIST_MAX_ITEMS): string {
  if (items.length <= limit) {
    return joinList(items);
  }
  const head = items.slice(0, limit).join(", ");
  return `${head} and ${items.length - limit} more`;
}

function projectLabel(change: PoolAssignRequestChange): string {
  const base = change.projectName ? `project ${change.projectName}` : `project ${change.targetId}`;
  if (change.targetId === DEFAULT_PROJECT_ID) {
    return `${base} (applies to every chat with no project)`;
  }
  return base;
}

function formatAllowedPoolWithPayer(change: PoolAssignRequestChange, id: string): string {
  const name = change.allowedPoolNames?.[id] ?? (id === "default" ? "Default Pool" : id);
  const payer =
    change.allowedPoolPayers?.[id] ??
    (id === "default" ? "Default Pool (instance default accounts)" : `${name} (${id})`);
  return `${name} (paid by ${payer})`;
}

function formatAllowedPoolsWithPayers(change: PoolAssignRequestChange): string {
  if (!Array.isArray(change.allowedPools) || change.allowedPools.length === 0) {
    return "Default Pool";
  }
  return joinList(change.allowedPools.map((id) => formatAllowedPoolWithPayer(change, id)));
}

function scopeWords(change: PoolAssignRequestChange): string {
  if (change.targetKind === "project") {
    return projectLabel(change);
  }
  if (change.targetKind === "agent") {
    return `agent ${change.targetId}${change.coversChildren ? " and its tasks" : ""}`;
  }
  if (change.targetKind === "spawn") {
    return change.coversChildren
      ? "the new teammate session and its children (this chat stays as it is)"
      : "the new teammate session only (this chat stays as it is)";
  }
  return change.coversChildren ? "this task and its children" : "this chat/task only";
}

function describeProjectPoolChange(change: PoolAssignRequestChange): string {
  const label = projectLabel(change);
  const parts: string[] = [];
  if (change.defaultPoolId !== undefined) {
    if (change.defaultPoolId === null) {
      parts.push(
        `clear ${label}'s default account pool (its chats then use the first allowed pool, or the Default Pool if there is no list)`,
      );
    } else {
      parts.push(`set ${label}'s default account pool to ${change.poolName} (paid by ${change.payerSummary})`);
    }
  }
  if (change.allowedPools !== undefined) {
    const targetPrefix = parts.length > 0 ? "allowed pools" : `${label}'s allowed account pools`;
    if (change.allowedPools === null) {
      parts.push(
        `clear ${targetPrefix} (only the project's default pool is then allowed, or the Default Pool if it has none)`,
      );
    } else if (change.previousAllowedPools && change.previousAllowedPools.length > 0) {
      parts.push(
        `change ${targetPrefix} from ${joinList(change.previousAllowedPools)} to ${formatAllowedPoolsWithPayers(change)}`,
      );
    } else {
      parts.push(`set ${targetPrefix} to ${formatAllowedPoolsWithPayers(change)}`);
    }
  }
  return parts.join(" and ");
}

function describePoolPlacementChange(change: PoolAssignRequestChange): string {
  const target = `account pool ${change.poolName} (paid by ${change.payerSummary})`;
  if (!change.placement) {
    return `reset account placement for ${target} to inherit the install setting`;
  }
  return `set account placement for ${target} to ${change.placement}`;
}

function formatFallbackSignInRef(profileId: string): string {
  const parsed = parseMachineSignInRef(profileId, { requireRegisteredProvider: false });
  if (!parsed) {
    return profileId;
  }
  const homeWords = parsed.home ? `home ${parsed.home}` : "default home";
  return `${parsed.provider} on ${parsed.nodeId}, ${homeWords}`;
}

function formatAddedSignInForCard(
  profileId: string,
  detail: PoolAssignAddedSignInSummary | undefined,
  poolServesNoProject: boolean,
): string {
  if (!detail) {
    return formatFallbackSignInRef(profileId);
  }
  const homeWords = detail.home ? `home ${detail.home}` : "default home";
  const accountWords = detail.account ? `, account ${detail.account}` : "";
  const location = `${detail.harnessName} on ${detail.computerName}, ${homeWords}${accountWords}`;
  const identity = detail.displayName ? `${detail.displayName} (${location})` : location;
  const notes: string[] = [];
  if (detail.otherPools && detail.otherPools.length > 0) {
    notes.push(`already in ${formatCappedList(detail.otherPools)}`);
  }
  if (detail.usedByProjects && detail.usedByProjects.length > 0) {
    if (poolServesNoProject) {
      notes.push("this pool is not any project's pool");
      notes.push(`used by agents in: ${formatCappedList(detail.usedByProjects)}`);
    } else {
      notes.push(`used by agents in: ${formatCappedList(detail.usedByProjects)}`);
      if (detail.otherProjectsWarning && detail.otherProjectsWarning.length > 0) {
        notes.push(`used by agents in another project: ${formatCappedList(detail.otherProjectsWarning)}`);
      }
    }
  } else {
    notes.push("no agent uses this sign-in yet");
  }
  return `${identity}; ${notes.join("; ")}`;
}

function describePoolHarnessSignInsChange(change: PoolAssignRequestChange): string {
  const target = `account pool ${change.poolName} (paid by ${change.payerSummary})`;
  const prev = change.previousHarnessSignInRefs ?? [];
  const next = change.harnessSignInRefs ?? [];
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  const added = next.filter((id) => !prevSet.has(id));
  const removed = prev.filter((id) => !nextSet.has(id));
  const addedById = new Map((change.addedHarnessSignIns ?? []).map((entry) => [entry.profileId, entry]));
  const poolServesNoProject = Boolean(change.poolServesNoProject);

  const addedLabels = added.map((id) => formatAddedSignInForCard(id, addedById.get(id), poolServesNoProject));
  const removedLabels = removed.map((id) => change.removedHarnessSignInLabels?.[id] ?? formatFallbackSignInRef(id));

  if (added.length > 0 && removed.length > 0) {
    return (
      `update harness sign-in references for ${target}: add ${formatCappedList(addedLabels)}; ` +
      `remove ${formatCappedList(removedLabels)} (machines stay signed in)`
    );
  }
  if (added.length > 0) {
    const noun = added.length === 1 ? "reference" : "references";
    return `add harness sign-in ${noun} to ${target}: ${formatCappedList(addedLabels)}`;
  }
  if (removed.length > 0) {
    const noun = removed.length === 1 ? "reference" : "references";
    const emptyNote = next.length === 0 ? "; the pool will have no sign-ins" : "";
    return `remove harness sign-in ${noun} from ${target}: ${formatCappedList(removedLabels)}${emptyNote} (machines stay signed in)`;
  }
  if (next.length === 0) {
    if (
      change.harnessSignInRefs === null &&
      !change.previousHarnessSignInRefsInvalid &&
      (change.previousHarnessSignInRefs === null || change.previousHarnessSignInRefs === undefined)
    ) {
      return `leave harness sign-in references unchanged for ${target} (this pool has never had a list)`;
    }
    return `remove harness sign-in references from ${target} so the pool has no sign-ins (machines stay signed in)`;
  }
  if (prev.length === next.length && prev.some((id, index) => id !== next[index])) {
    return `reorder harness sign-in references for ${target}`;
  }
  return `keep harness sign-in references unchanged for ${target}`;
}

function describePoolAllowedHarnessesChange(change: PoolAssignRequestChange): string {
  const target = `account pool ${change.poolName} (paid by ${change.payerSummary})`;
  const next = change.allowedHarnesses && change.allowedHarnesses.length > 0 ? change.allowedHarnesses : null;
  if (change.previousAllowedHarnessesInvalid) {
    if (!next) {
      return `widen which harnesses ${target} may run on from none allowed (invalid stored value) to all compatible`;
    }
    return `widen which harnesses ${target} may run on from none allowed (invalid stored value) to ${formatCappedList(next)}`;
  }
  const prev =
    change.previousAllowedHarnesses && change.previousAllowedHarnesses.length > 0
      ? change.previousAllowedHarnesses
      : null;

  if (!prev && !next) {
    return `keep allowed harnesses for ${target} at all compatible`;
  }
  if (!prev && next) {
    return `narrow which harnesses ${target} may run on from all compatible to ${formatCappedList(next)}`;
  }
  if (prev && !next) {
    return `widen which harnesses ${target} may run on from ${formatCappedList(prev)} to all compatible`;
  }
  const prevList = prev!;
  const nextList = next!;
  const prevSet = new Set(prevList);
  const nextSet = new Set(nextList);
  const added = nextList.filter((h) => !prevSet.has(h));
  const removed = prevList.filter((h) => !nextSet.has(h));
  if (added.length > 0 && removed.length === 0) {
    return (
      `widen which harnesses ${target} may run on from ${formatCappedList(prevList)} to ${formatCappedList(nextList)} ` +
      `(adding ${formatCappedList(added)})`
    );
  }
  if (removed.length > 0 && added.length === 0) {
    return (
      `narrow which harnesses ${target} may run on from ${formatCappedList(prevList)} to ${formatCappedList(nextList)} ` +
      `(removing ${formatCappedList(removed)})`
    );
  }
  if (added.length > 0 && removed.length > 0) {
    return (
      `change which harnesses ${target} may run on from ${formatCappedList(prevList)} to ${formatCappedList(nextList)} ` +
      `(adding ${formatCappedList(added)}; removing ${formatCappedList(removed)})`
    );
  }
  return `keep allowed harnesses for ${target} at ${formatCappedList(nextList)}`;
}

/** Routing kinds in the words the Accounts pages use. */
function kindWords(kinds: readonly string[]): string {
  return joinList(kinds.map((kind) => (isRoutingKind(kind) ? ROUTING_KIND_LABELS[kind] : kind)));
}

function formatPoolStrategyWords(strategy: PoolAssignStrategy): string {
  if (strategy.kind === "inherit") {
    return "inherit routing";
  }
  if (strategy.kind === "profile") {
    return `profile ${strategy.profileId}`;
  }
  return strategy.models && strategy.models.length > 0 ? `auto (${joinList(strategy.models)})` : "auto";
}

/** An account as the card names it: its name, with its id where another account of the change has the same name. */
function accountNameWords(change: PoolAssignRequestChange, id: string): string {
  const names = change.accountNames ?? {};
  const name = names[id];
  if (!name) {
    return id;
  }
  return Object.entries(names).some(([other, otherName]) => other !== id && otherName === name)
    ? `${name} (${id})`
    : name;
}

/** Accounts being added, each with the other pools it is already in. */
function addedAccountWords(change: PoolAssignRequestChange, ids: readonly string[]): string {
  return joinList(
    ids.map((id) => {
      const pools = change.accountOtherPools?.[id];
      const name = accountNameWords(change, id);
      return pools ? `${name} (also in ${joinList(pools)})` : name;
    }),
  );
}

function describeAgentUnassignChange(change: PoolAssignRequestChange): string {
  const who = change.agentName ?? change.targetId;
  const next = change.nextPools ?? [];
  const nextPoolClause =
    next.length === 1 && next[0] && !next[0].chats
      ? `next pool will be ${next[0].poolName} (paid by ${next[0].payerSummary})`
      : `next pools will be ${joinList(
          next.map(
            (entry) =>
              `${entry.poolName} (paid by ${entry.payerSummary}) in ${joinList(entry.projects)}${entry.chats ? NEXT_POOL_CHATS_WORDS[entry.chats] : ""}`,
          ),
        )}`;
  const elsewhere = "chats in any other project pay by that project's settings";
  if (change.previousPoolId) {
    return (
      `unassign agent ${who} from account pool ${change.poolName}; ${nextPoolClause}; ${elsewhere} ` +
      "(does not delete the pool or disconnect accounts)"
    );
  }
  return (
    `unassign agent ${who}'s default account pool; ${nextPoolClause}; ${elsewhere} ` +
    "(does not delete any pool or disconnect accounts)"
  );
}

function describePoolCreateChange(change: PoolAssignRequestChange): string {
  const details: string[] = [];
  if (change.accountOrder && change.accountOrder.length > 0) {
    details.push(`accounts: ${addedAccountWords(change, change.accountOrder)}`);
  }
  if (change.placement) {
    details.push(`placement: ${change.placement}`);
  }
  if (change.strategy && change.strategy.kind !== "inherit") {
    details.push(`strategy: ${formatPoolStrategyWords(change.strategy)}`);
  }
  if (change.disabledKinds) {
    const disabled = Object.keys(change.disabledKinds);
    if (disabled.length > 0) {
      details.push(`disabled capabilities: ${kindWords(disabled)}`);
    }
  }
  if (change.harnessSignInRefs && change.harnessSignInRefs.length > 0) {
    const addedById = new Map((change.addedHarnessSignIns ?? []).map((entry) => [entry.profileId, entry]));
    const labels = change.harnessSignInRefs.map((id) => formatAddedSignInForCard(id, addedById.get(id), true));
    details.push(`harness sign-ins: ${joinList(labels)}`);
  } else if (change.harnessSignInRefs) {
    details.push("harness sign-ins: none");
  }
  if (change.allowedHarnesses && change.allowedHarnesses.length > 0) {
    details.push(`allowed harnesses: ${joinList(change.allowedHarnesses)}`);
  }
  const base = `create account pool ${change.poolName} (${change.poolId})`;
  return details.length > 0 ? `${base} with ${details.join("; ")}` : base;
}

/**
 * What a pool update asks for: `action`, which the lines after the answer repeat, and `meaning`, the sentences only the
 * question adds, with the order it leaves and what it means for the bill.
 */
function poolUpdateWords(change: PoolAssignRequestChange): { action: string; meaning: string[] } {
  const named = (id: string) => accountNameWords(change, id);
  const target = `account pool ${change.poolName} (paid by ${change.payerSummary})`;
  const edits: string[] = [];
  let added: string[] = [];
  let removed: string[] = [];
  if (change.nextPoolName && change.nextPoolName !== change.poolName) {
    edits.push(`rename to ${change.nextPoolName}`);
  }
  if (change.accountOrder !== undefined) {
    const prev = change.previousAccountOrder ?? [];
    const prevSet = new Set(prev);
    const nextSet = new Set(change.accountOrder);
    added = change.accountOrder.filter((id) => !prevSet.has(id));
    removed = prev.filter((id) => !nextSet.has(id));
    if (added.length > 0) {
      edits.push(`add ${addedAccountWords(change, added)}`);
    }
    if (removed.length > 0) {
      edits.push(`remove ${joinList(removed.map(named))} (accounts stay connected in their other pools)`);
    }
    // The whole list is written, so its order is always said, whatever else changes in it.
    if (change.accountOrder.length > 0) {
      edits.push(`set account order to ${joinList(change.accountOrder.map(named))}`);
    }
  }
  if (change.disabledKinds !== undefined) {
    const before = Object.keys(change.previousDisabledKinds ?? {});
    const after = Object.keys(change.disabledKinds ?? {});
    const turnedOn = before.filter((kind) => !after.includes(kind));
    const turnedOff = after.filter((kind) => !before.includes(kind));
    if (turnedOn.length > 0) {
      edits.push(`turn on ${kindWords(turnedOn)}`);
    }
    if (turnedOff.length > 0) {
      edits.push(`turn off ${kindWords(turnedOff)}`);
    }
    if (turnedOn.length === 0 && turnedOff.length === 0) {
      edits.push("keep capabilities as they are");
    }
  }
  if (change.strategy !== undefined) {
    edits.push(`set strategy to ${formatPoolStrategyWords(change.strategy)}`);
  }
  if (change.placement !== undefined) {
    edits.push(change.placement ? `set placement to ${change.placement}` : "reset placement to inherit");
  }
  const affected: string[] = [];
  if (change.affectedProjects && change.affectedProjects.length > 0) {
    affected.push(
      `${change.affectedProjects.length === 1 ? "project" : "projects"} ${formatCappedList(change.affectedProjects)}`,
    );
  }
  if (change.affectedAgents && change.affectedAgents.length > 0) {
    affected.push(
      `${change.affectedAgents.length === 1 ? "agent" : "agents"} ${formatCappedList(change.affectedAgents)}`,
    );
  }
  if (typeof change.boundApiKeyCount === "number" && change.boundApiKeyCount > 0) {
    affected.push(`${change.boundApiKeyCount} bound API ${change.boundApiKeyCount === 1 ? "key" : "keys"}`);
  }
  const affects = affected.length > 0 ? ` (affects ${affected.join("; ")})` : "";
  const order = (change.accountOrder ?? []).map(named).join(", ");
  const accounts = `${change.poolName}'s accounts`;
  const first = (change.billsFirst ?? []).map(named);
  const adds = (change.billsAdded ?? []).map(named);
  const stay = (change.billsStay ?? []).map(named);
  // A change of one kind that touches the bill is said in one plain sentence; any other lists its edits.
  const listEdits =
    change.accountOrder === undefined ? 0 : 1 + (added.length > 0 ? 1 : 0) + (removed.length > 0 ? 1 : 0);
  if (change.accountOrder?.length && edits.length === listEdits) {
    if (first.length > 0 && listEdits === 1) {
      return { action: `change the order of ${accounts} to ${order}${affects}`, meaning: [billsFirstWords(first)] };
    }
    if (first.length === 0 && adds.length > 0 && removed.length === 0) {
      return {
        action: `add ${addedAccountWords(change, added)} to ${accounts}${affects}`,
        meaning: [`The order is then ${order}`, `${joinList(adds)} can add to your bill`],
      };
    }
    if (first.length === 0 && stay.length > 0 && added.length === 0) {
      return {
        action: `take ${joinList(removed.map(named))} out of ${accounts}${affects}`,
        meaning: [
          `The order is then ${order}`,
          billsStayWords(stay),
          `${joinList(removed.map(named))} ${removed.length === 1 ? "stays connected in its" : "stay connected in their"} other pools`,
        ],
      };
    }
  }
  return {
    action: `${edits.length > 0 ? `update ${target}: ${edits.join("; ")}` : `update ${target}`}${affects}`,
    meaning: [
      ...(adds.length > 0 ? [`This adds ${joinList(adds)}, which can add to your bill`] : []),
      ...(stay.length > 0 ? [billsStayWords(stay)] : []),
      ...(first.length > 0 ? [billsFirstWords(first)] : []),
    ],
  };
}

const billsFirstWords = (names: readonly string[]) =>
  `This puts ${joinList(names)}, which can add to your bill, ahead of accounts that can't`;

const billsStayWords = (names: readonly string[]) =>
  `${joinList(names)}, which can add to your bill, ${names.length === 1 ? "stays" : "stay"} in the pool`;

/** The accounts' names, and what the change means for the bill; an account that doesn't fit the change is left out. */
function accountFactsOf(
  raw: Record<string, unknown>,
  accountOrder: readonly string[] | undefined,
  previousAccountOrder: readonly string[] | undefined,
): Pick<PoolAssignRequestChange, "billsFirst" | "billsAdded" | "billsStay" | "accountNames"> {
  const listed = (ids: unknown, wasInPool: boolean) =>
    (Array.isArray(ids) ? ids : []).filter(
      (id): id is string =>
        typeof id === "string" &&
        accountOrder?.includes(id) === true &&
        (previousAccountOrder?.includes(id) ?? false) === wasInPool,
    );
  const billsFirst = listed(raw.billsFirst, true);
  const billsAdded = listed(raw.billsAdded, false);
  const billsStay = listed(raw.billsStay, true);
  const names = (raw.accountNames && typeof raw.accountNames === "object" ? raw.accountNames : {}) as Record<
    string,
    unknown
  >;
  const accountNames = Object.fromEntries(
    [...new Set([...(accountOrder ?? []), ...(previousAccountOrder ?? [])])].flatMap((id) => {
      const name = Object.hasOwn(names, id) ? names[id] : undefined;
      return typeof name === "string" && name.trim() && name.length <= 120 && !/[\r\n]/u.test(name)
        ? [[id, name.trim()]]
        : [];
    }),
  );
  return {
    ...(billsFirst.length > 0 ? { billsFirst } : {}),
    ...(billsAdded.length > 0 ? { billsAdded } : {}),
    ...(billsStay.length > 0 ? { billsStay } : {}),
    ...(Object.keys(accountNames).length > 0 ? { accountNames } : {}),
  };
}

function describePoolDeleteChange(change: PoolAssignRequestChange): string {
  const accounts = change.accountOrder ?? [];
  const notes: string[] = [
    accounts.length > 0
      ? `its accounts stay connected in their other pools: ${joinList(accounts)}`
      : "it has no accounts",
  ];
  const signIns = change.previousHarnessSignInRefs ?? [];
  if (change.previousHarnessSignInRefsInvalid) {
    notes.push("its harness sign-in list can't be read and goes with it, without disconnecting any computer");
  } else if (signIns.length > 0) {
    const labels = signIns.map((id) => change.removedHarnessSignInLabels?.[id] ?? formatFallbackSignInRef(id));
    notes.push(`its harness sign-ins leave the pool without disconnecting any computer: ${joinList(labels)}`);
  }
  return `delete account pool ${change.poolName} (paid by ${change.payerSummary}); ${notes.join("; ")}`;
}

/** The card's plain words for a placement-stop change: "use accounts until 0% is left (default 3%)". */
export function describePlacementStopChange(change: PoolAssignRequestChange): string {
  const left =
    typeof change.stopPercentLeft === "number" ? change.stopPercentLeft : DEFAULT_PLACEMENT_STOP_PERCENT_LEFT;
  return `use accounts until ${left}% is left (default ${DEFAULT_PLACEMENT_STOP_PERCENT_LEFT}%)`;
}

/** What the change asks for, as the end of "Nova asks to <this>". */
export function describePoolAssignChangeAsked(change: PoolAssignRequestChange): string {
  if (change.targetKind === "placement-stop") {
    return describePlacementStopChange(change);
  }
  if (change.targetKind === "placement") {
    return describePoolPlacementChange(change);
  }
  if (change.targetKind === "harness-sign-ins") {
    return describePoolHarnessSignInsChange(change);
  }
  if (change.targetKind === "allowed-harnesses") {
    return describePoolAllowedHarnessesChange(change);
  }
  if (change.targetKind === "agent-unassign") {
    return describeAgentUnassignChange(change);
  }
  if (change.targetKind === "pool-create") {
    return describePoolCreateChange(change);
  }
  if (change.targetKind === "pool-update") {
    const { action, meaning } = poolUpdateWords(change);
    return [action, ...meaning].join(". ");
  }
  if (change.targetKind === "pool-delete") {
    return describePoolDeleteChange(change);
  }
  if (change.targetKind === "project") {
    return describeProjectPoolChange(change);
  }
  const projectPhrase = change.projectName
    ? `project ${change.projectName}'s allowed pools`
    : "this project's allowed pools";
  if (change.targetKind === "spawn") {
    return (
      `start a teammate on account pool ${change.poolName} (paid by ${change.payerSummary}), which is outside ${projectPhrase}, ` +
      `covering ${scopeWords(change)}`
    );
  }
  return (
    `use account pool ${change.poolName} (paid by ${change.payerSummary}), which is outside ${projectPhrase}, ` +
    `covering ${scopeWords(change)}`
  );
}

/** What the asking agent is told once the operator answers the card. */
export function describePoolAssignRequestOutcome(
  change: PoolAssignRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  if (
    change.targetKind === "placement" ||
    change.targetKind === "project" ||
    change.targetKind === "placement-stop" ||
    change.targetKind === "harness-sign-ins" ||
    change.targetKind === "allowed-harnesses" ||
    change.targetKind === "agent-unassign" ||
    change.targetKind === "pool-create" ||
    change.targetKind === "pool-update" ||
    change.targetKind === "pool-delete"
  ) {
    const action =
      change.targetKind === "placement"
        ? describePoolPlacementChange(change)
        : change.targetKind === "placement-stop"
          ? describePlacementStopChange(change)
          : change.targetKind === "harness-sign-ins"
            ? describePoolHarnessSignInsChange(change)
            : change.targetKind === "allowed-harnesses"
              ? describePoolAllowedHarnessesChange(change)
              : change.targetKind === "agent-unassign"
                ? describeAgentUnassignChange(change)
                : change.targetKind === "pool-create"
                  ? describePoolCreateChange(change)
                  : change.targetKind === "pool-update"
                    ? poolUpdateWords(change).action
                    : change.targetKind === "pool-delete"
                      ? describePoolDeleteChange(change)
                      : describeProjectPoolChange(change);
    switch (status) {
      case "approved":
        return `The operator approved the request to ${action}. Continue the task.`;
      case "denied":
        return `The operator declined the request to ${action}. Nothing changed.`;
      case "expired":
        return `Nobody answered the request to ${action} in time, so nothing changed. Ask again only if you still need it.`;
    }
  }
  const scope = scopeWords(change);
  if (change.targetKind === "spawn") {
    switch (status) {
      case "approved":
        return `The operator approved starting a teammate on account pool ${change.poolName} (paid by ${change.payerSummary}) for ${scope}. Continue the task.`;
      case "denied":
        return `The operator declined starting a teammate on account pool ${change.poolName} (paid by ${change.payerSummary}) for ${scope}. Nothing changed. Continue within the project's allowed pools.`;
      case "expired":
        return (
          `Nobody answered the request to start a teammate on account pool ${change.poolName} (paid by ${change.payerSummary}) in time, so nothing changed. ` +
          "Continue within the project's allowed pools, and ask again only if you still need it."
        );
    }
  }
  switch (status) {
    case "approved":
      return `The operator approved using account pool ${change.poolName} (paid by ${change.payerSummary}) for ${scope}. Continue the task.`;
    case "denied":
      return `The operator declined using account pool ${change.poolName} (paid by ${change.payerSummary}) for ${scope}. Nothing changed. Continue within the project's allowed pools.`;
    case "expired":
      return (
        `Nobody answered the request to use account pool ${change.poolName} (paid by ${change.payerSummary}) in time, so nothing changed. ` +
        "Continue within the project's allowed pools, and ask again only if you still need it."
      );
  }
}
