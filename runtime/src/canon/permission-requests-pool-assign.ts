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

const DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
/** A `placement-stop` card is about the whole install: its target, and the pool it names, are fixed. */
export const PLACEMENT_STOP_TARGET_ID = "install";
export const PLACEMENT_STOP_POOL_ID = "default";
const POOL_ASSIGN_PLACEMENTS = ["spread", "fill", "reserve"] as const;
export type PoolAssignPlacement = (typeof POOL_ASSIGN_PLACEMENTS)[number];
export type PoolAssignAllowedHarness = PoolHarnessId;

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
   * Whether the assignment targets a session/task, a newly spawned teammate, an agent default, a project, a pool's
   * placement strategy, the install's placement stop (`auth.placement.stopPercentLeft`, every pool), a pool's harness
   * sign-in references, or a pool's allowed harnesses list.
   */
  targetKind:
    | "session"
    | "spawn"
    | "agent"
    | "project"
    | "placement"
    | "placement-stop"
    | "harness-sign-ins"
    | "allowed-harnesses";
  /**
   * Session key (`session`), requesting parent session key (`spawn`), agent ID (`agent`), project ID (`project`), pool
   * ID (`placement`, `harness-sign-ins`, `allowed-harnesses`), or `install` (`placement-stop`).
   */
  targetId: string;
  /** Whether approval covers this task and its delegated children. */
  coversChildren: boolean;
  /** Placement scope only: explicit per-pool placement override (`null` clears to inherit the install setting). */
  placement?: PoolAssignPlacement | null;
  /** Placement-stop scope only: percent left (0-50) at which an account takes no new session; `null` clears to the default. */
  stopPercentLeft?: number | null;
  /** Harness-sign-ins scope only: ordered machine sign-in account ids (`null` clears all references without disconnecting). */
  harnessSignInRefs?: string[] | null;
  /** Harness-sign-ins scope only: stored sign-in refs at ask time (`null` when none); checked on approve. */
  previousHarnessSignInRefs?: string[] | null;
  /** Harness-sign-ins scope only: true when stored sign-in refs had a read error at ask time. */
  previousHarnessSignInRefsInvalid?: true;
  /** Harness-sign-ins scope only: resolved display facts for each sign-in being added. */
  addedHarnessSignIns?: PoolAssignAddedSignInSummary[];
  /** Harness-sign-ins scope only: short human labels for sign-ins being removed (keyed by profileId). */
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
  /** Project scope only: explicit `defaultPoolId` to write (`null` clears to inherit Default Pool). */
  defaultPoolId?: string | null;
  /** Project scope only: explicit `allowedPools` to write (`null` clears to inherit Default Pool). */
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
    raw.targetKind === "project" ||
    raw.targetKind === "placement" ||
    raw.targetKind === "placement-stop" ||
    raw.targetKind === "harness-sign-ins" ||
    raw.targetKind === "allowed-harnesses"
      ? raw.targetKind
      : undefined;
  if (!targetKind) {
    return {
      ok: false,
      reason:
        'targetKind must be "session", "spawn", "agent", "project", "placement", "placement-stop", "harness-sign-ins", or "allowed-harnesses"',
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
      return { ok: false, reason: 'placement pool-assign requires placement ("spread", "fill", "reserve", or null)' };
    }
    if (raw.placement === null) {
      placement = null;
    } else if (
      typeof raw.placement === "string" &&
      (POOL_ASSIGN_PLACEMENTS as readonly string[]).includes(raw.placement.trim().toLowerCase())
    ) {
      placement = raw.placement.trim().toLowerCase() as PoolAssignPlacement;
    } else {
      return { ok: false, reason: 'placement must be "spread", "fill", "reserve", or null' };
    }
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
      harnessSignInRefs = out.length > 0 ? out : null;
    }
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
        previousHarnessSignInRefs = out.length > 0 ? out : null;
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
    const parsedAdded = normalizeAddedHarnessSignIns(raw.addedHarnessSignIns);
    if (!parsedAdded.ok) {
      return parsedAdded;
    }
    addedHarnessSignIns = parsedAdded.list;

    const parsedRemovedLabels = normalizeRemovedSignInLabels(raw.removedHarnessSignInLabels);
    if (!parsedRemovedLabels.ok) {
      return parsedRemovedLabels;
    }
    removedHarnessSignInLabels = parsedRemovedLabels.map;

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
    return `remove harness sign-in ${noun} from ${target}: ${formatCappedList(removedLabels)} (machines stay signed in)`;
  }
  if (next.length === 0) {
    return `remove harness sign-in references from ${target} (machines stay signed in)`;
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
    change.targetKind === "allowed-harnesses"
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
