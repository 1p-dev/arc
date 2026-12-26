/**
 * A `pool-assign` permission request's change, as the card reads it off the wire: an agent asks to use or assign an
 * account pool outside its project's allowed pools, bind an agent's default pool, set a project's pools, a pool's
 * placement, the install's placement stop, a pool's harness sign-in references, or a pool's allowed harnesses, to
 * create, update or delete a pool, or to unassign an agent's own pool
 * (`runtime/src/canon/permission-requests-pool-assign.ts`). The card draws it in `PoolAssignTerms`, with the same facts
 * block the operator's own cross-payer dialog uses.
 */

import { appliesToWords } from "@/components/pools/pool-chooser-model";
import { parseAccountPoolPlacement, type AccountPoolPlacement } from "@/gateway/accountPools";
import { poolHarnessLabel, summarizePoolPlacement } from "@/lib/accountPoolDisplay";
import {
  isPoolLifecycleKind,
  readPoolLifecycleFields,
  type PoolLifecycleFields,
  type PoolLifecycleKind,
} from "./pool-lifecycle-change";

export interface PoolAssignAddedSignInSummary {
  profileId: string;
  displayName?: string;
  harnessName: string;
  computerName: string;
  home?: string;
  account?: string;
  otherPools?: string[];
  usedByProjects?: string[];
  otherProjectsWarning?: string[];
}

export interface PoolAssignChange extends PoolLifecycleFields {
  kind: "pool-assign";
  poolId: string;
  poolName: string;
  /** Who pays, one line, as the runtime wrote it. */
  payerSummary: string;
  targetKind:
    | "session"
    | "spawn"
    | "agent"
    | "project"
    | "placement"
    | "placement-stop"
    | "harness-sign-ins"
    | "allowed-harnesses"
    | PoolLifecycleKind;
  targetId: string;
  /** Whether approval covers the task's delegated children too. */
  coversChildren: boolean;
  /** Placement scope only: target placement strategy (`null` clears to inherit install setting). */
  placement?: AccountPoolPlacement | null;
  /** Placement-stop scope only: percent left at which an account takes no new session (`null`: the default). */
  stopPercentLeft?: number | null;
  /** Harness-sign-ins scope only: target ordered machine sign-in ids (`null` clears all references). */
  harnessSignInRefs?: string[] | null;
  /** Harness-sign-ins scope only: stored sign-in refs at ask time (`null` when none). */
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
  allowedHarnesses?: string[] | null;
  /** Allowed-harnesses scope only: stored allowed harnesses at ask time (`null` for all compatible). */
  previousAllowedHarnesses?: string[] | null;
  /** Allowed-harnesses scope only: true when stored allowed harnesses were unreadable/invalid at ask time. */
  previousAllowedHarnessesInvalid?: true;
  projectName?: string;
  /** Project scope only: the pools the project allowed before this change, by name where the ask named them. */
  previousAllowedPools?: string[];
  allowedPoolNames?: Record<string, string>;
}

const line = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The runtime's default placement stop (`runtime/src/canon/placement-stop.ts`), for the card's words. */
const DEFAULT_PLACEMENT_STOP_PERCENT_LEFT = 3;
const MAX_PLACEMENT_STOP_PERCENT_LEFT = 50;

function readNames(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [id, name] of Object.entries(value as Record<string, unknown>)) {
    if (typeof name === "string" && name.trim()) out[id] = name.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

type ParseResult<T> = { ok: true; value: T } | { ok: false };

function parseStrictStringList(
  value: unknown,
  opts: { allowEmpty?: boolean; lowercase?: boolean } = {},
): ParseResult<string[]> {
  if (!Array.isArray(value)) return { ok: false };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return { ok: false };
    const trimmed = opts.lowercase ? item.trim().toLowerCase() : item.trim();
    if (!trimmed) return { ok: false };
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  if (!opts.allowEmpty && out.length === 0) return { ok: false };
  return { ok: true, value: out };
}

function parseStrictOptionalStringList(value: unknown): ParseResult<string[] | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  const parsed = parseStrictStringList(value, { allowEmpty: true });
  if (!parsed.ok) return { ok: false };
  return { ok: true, value: parsed.value.length > 0 ? parsed.value : undefined };
}

function parseStrictRemovedSignInLabels(
  value: unknown,
): ParseResult<Record<string, string> | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false };
  const out: Record<string, string> = {};
  for (const [id, label] of Object.entries(value as Record<string, unknown>)) {
    const trimmedId = id.trim();
    if (!trimmedId || typeof label !== "string" || !label.trim()) return { ok: false };
    out[trimmedId] = label.trim();
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

function parseStrictOptionalLine(value: unknown): ParseResult<string | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "string" || !value.trim()) return { ok: false };
  return { ok: true, value: value.trim() };
}

function parseStrictAddedHarnessSignIns(
  value: unknown,
): ParseResult<PoolAssignAddedSignInSummary[] | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(value)) return { ok: false };
  const out: PoolAssignAddedSignInSummary[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false };
    const rec = entry as Record<string, unknown>;
    const profileId = line(rec.profileId);
    const harnessName = line(rec.harnessName);
    const computerName = line(rec.computerName);
    if (!profileId || !harnessName || !computerName) return { ok: false };
    const displayName = parseStrictOptionalLine(rec.displayName);
    const home = parseStrictOptionalLine(rec.home);
    const account = parseStrictOptionalLine(rec.account);
    const otherPools = parseStrictOptionalStringList(rec.otherPools);
    const usedByProjects = parseStrictOptionalStringList(rec.usedByProjects);
    const otherProjectsWarning = parseStrictOptionalStringList(rec.otherProjectsWarning);
    if (
      !displayName.ok ||
      !home.ok ||
      !account.ok ||
      !otherPools.ok ||
      !usedByProjects.ok ||
      !otherProjectsWarning.ok
    ) {
      return { ok: false };
    }
    if (!seen.has(profileId)) {
      seen.add(profileId);
      out.push({
        profileId,
        ...(displayName.value ? { displayName: displayName.value } : {}),
        harnessName,
        computerName,
        ...(home.value ? { home: home.value } : {}),
        ...(account.value ? { account: account.value } : {}),
        ...(otherPools.value ? { otherPools: otherPools.value } : {}),
        ...(usedByProjects.value ? { usedByProjects: usedByProjects.value } : {}),
        ...(otherProjectsWarning.value ? { otherProjectsWarning: otherProjectsWarning.value } : {}),
      });
    }
  }
  return { ok: true, value: out.length > 0 ? out : undefined };
}

/** A `pool-assign` change off the wire, or undefined when it is not one this build can draw. */
export function readPoolAssignChange(raw: Record<string, unknown>): PoolAssignChange | undefined {
  const poolId = line(raw.poolId);
  const poolName = line(raw.poolName);
  const payerSummary = line(raw.payerSummary);
  const targetId = line(raw.targetId);
  const targetKind =
    raw.targetKind === "session" ||
    raw.targetKind === "spawn" ||
    raw.targetKind === "agent" ||
    raw.targetKind === "project" ||
    raw.targetKind === "placement" ||
    raw.targetKind === "placement-stop" ||
    raw.targetKind === "harness-sign-ins" ||
    raw.targetKind === "allowed-harnesses" ||
    isPoolLifecycleKind(raw.targetKind)
      ? raw.targetKind
      : undefined;
  if (!poolId || !poolName || !payerSummary || !targetId || !targetKind || typeof raw.coversChildren !== "boolean") {
    return undefined;
  }
  const lifecycle = isPoolLifecycleKind(targetKind) ? readPoolLifecycleFields(targetKind, raw) : {};
  if (!lifecycle) return undefined;

  let placement: AccountPoolPlacement | null | undefined;
  if (targetKind === "placement") {
    if (raw.placement === null) {
      placement = null;
    } else {
      const parsed = parseAccountPoolPlacement(raw.placement);
      if (!parsed) return undefined;
      placement = parsed;
    }
  }
  let stopPercentLeft: number | null | undefined;
  if (targetKind === "placement-stop") {
    const value = raw.stopPercentLeft;
    if (value === null) {
      stopPercentLeft = null;
    } else if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= MAX_PLACEMENT_STOP_PERCENT_LEFT
    ) {
      stopPercentLeft = value;
    } else {
      return undefined;
    }
  }

  let harnessSignInRefs: string[] | null | undefined;
  let previousHarnessSignInRefs: string[] | null | undefined;
  let previousHarnessSignInRefsInvalid: true | undefined;
  let addedHarnessSignIns: PoolAssignAddedSignInSummary[] | undefined;
  let removedHarnessSignInLabels: Record<string, string> | undefined;
  let poolServesNoProject: true | undefined;
  if (targetKind === "harness-sign-ins") {
    if (targetId.toLowerCase() !== poolId.toLowerCase()) return undefined;
    if (raw.harnessSignInRefs === null) {
      harnessSignInRefs = null;
    } else {
      const parsed = parseStrictStringList(raw.harnessSignInRefs, { allowEmpty: true });
      if (!parsed.ok) return undefined;
      harnessSignInRefs = parsed.value.length > 0 ? parsed.value : null;
    }
    if ("previousHarnessSignInRefs" in raw && raw.previousHarnessSignInRefs !== undefined) {
      if (raw.previousHarnessSignInRefs === null) {
        previousHarnessSignInRefs = null;
      } else {
        const parsed = parseStrictStringList(raw.previousHarnessSignInRefs, { allowEmpty: true });
        if (!parsed.ok) return undefined;
        previousHarnessSignInRefs = parsed.value.length > 0 ? parsed.value : null;
      }
    }
    if ("previousHarnessSignInRefsInvalid" in raw && raw.previousHarnessSignInRefsInvalid !== undefined) {
      if (typeof raw.previousHarnessSignInRefsInvalid !== "boolean") return undefined;
      if (raw.previousHarnessSignInRefsInvalid) {
        previousHarnessSignInRefsInvalid = true;
      }
    }
    const parsedAdded = parseStrictAddedHarnessSignIns(raw.addedHarnessSignIns);
    if (!parsedAdded.ok) return undefined;
    addedHarnessSignIns = parsedAdded.value;

    const parsedRemoved = parseStrictRemovedSignInLabels(raw.removedHarnessSignInLabels);
    if (!parsedRemoved.ok) return undefined;
    removedHarnessSignInLabels = parsedRemoved.value;

    if ("poolServesNoProject" in raw && raw.poolServesNoProject !== undefined) {
      if (typeof raw.poolServesNoProject !== "boolean") return undefined;
      if (raw.poolServesNoProject) {
        poolServesNoProject = true;
      }
    }
  }

  let allowedHarnesses: string[] | null | undefined;
  let previousAllowedHarnesses: string[] | null | undefined;
  let previousAllowedHarnessesInvalid: true | undefined;
  if (targetKind === "allowed-harnesses") {
    if (targetId.toLowerCase() !== poolId.toLowerCase()) return undefined;
    if (raw.allowedHarnesses === null) {
      allowedHarnesses = null;
    } else {
      const parsed = parseStrictStringList(raw.allowedHarnesses, { allowEmpty: false, lowercase: true });
      if (!parsed.ok) return undefined;
      allowedHarnesses = parsed.value;
    }
    if ("previousAllowedHarnesses" in raw && raw.previousAllowedHarnesses !== undefined) {
      if (raw.previousAllowedHarnesses === null) {
        previousAllowedHarnesses = null;
      } else {
        const parsed = parseStrictStringList(raw.previousAllowedHarnesses, { allowEmpty: false, lowercase: true });
        if (!parsed.ok) return undefined;
        previousAllowedHarnesses = parsed.value;
      }
    }
    if ("previousAllowedHarnessesInvalid" in raw && raw.previousAllowedHarnessesInvalid !== undefined) {
      if (typeof raw.previousAllowedHarnessesInvalid !== "boolean") return undefined;
      if (raw.previousAllowedHarnessesInvalid) {
        previousAllowedHarnessesInvalid = true;
      }
    }
  }

  const projectName = line(raw.projectName) || undefined;
  const previous = Array.isArray(raw.previousAllowedPools)
    ? raw.previousAllowedPools.filter((id): id is string => typeof id === "string" && id.trim() !== "")
    : undefined;
  const allowedPoolNames = readNames(raw.allowedPoolNames);
  return {
    kind: "pool-assign",
    poolId,
    poolName,
    payerSummary,
    targetKind,
    targetId,
    coversChildren: raw.coversChildren,
    ...lifecycle,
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
    ...(projectName ? { projectName } : {}),
    ...(previous && previous.length > 0 ? { previousAllowedPools: previous } : {}),
    ...(allowedPoolNames ? { allowedPoolNames } : {}),
  };
}

/** Format an allowed-harnesses list (`null` for all compatible, empty/invalid fails closed, `undefined` is not reported). */
export function formatPoolAssignAllowedHarnesses(
  harnesses: readonly string[] | null | undefined,
  invalid?: true,
): string {
  if (invalid) return "None allowed (invalid stored value)";
  if (harnesses === null) return "All compatible";
  if (harnesses === undefined) return "Not reported";
  if (harnesses.length === 0) return "None allowed (invalid stored value)";
  return harnesses.map((id) => poolHarnessLabel(id)).join(", ");
}

/** Diff between previous and target harness sign-in references on a `harness-sign-ins` card. */
export function poolAssignHarnessSignInDiff(change: PoolAssignChange): {
  addedIds: string[];
  removedIds: string[];
  reordered: boolean;
  clearingAll: boolean;
} {
  const prev = change.previousHarnessSignInRefs ?? [];
  const next = change.harnessSignInRefs ?? [];
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  const addedIds = next.filter((id) => !prevSet.has(id));
  const removedIds = prev.filter((id) => !nextSet.has(id));
  const reordered =
    addedIds.length === 0 &&
    removedIds.length === 0 &&
    prev.length === next.length &&
    prev.some((id, index) => id !== next[index]);
  const clearingAll = next.length === 0;
  return { addedIds, removedIds, reordered, clearingAll };
}

/** What the approval covers, as the card's "Applies to" row (the runtime's own scope words). */
export function poolAssignAppliesTo(change: PoolAssignChange): string {
  if (change.targetKind === "placement-stop") {
    const left = change.stopPercentLeft ?? DEFAULT_PLACEMENT_STOP_PERCENT_LEFT;
    return `Use accounts until ${left}% is left (default ${DEFAULT_PLACEMENT_STOP_PERCENT_LEFT}%)`;
  }
  if (change.targetKind === "placement") {
    return `Account placement for ${change.poolName}: ${summarizePoolPlacement(change.placement ?? undefined)}`;
  }
  if (change.targetKind === "harness-sign-ins") {
    return `Harness sign-ins for ${change.poolName}`;
  }
  if (change.targetKind === "allowed-harnesses") {
    if (change.previousAllowedHarnessesInvalid) {
      const target = `account pool ${change.poolName} (paid by ${change.payerSummary})`;
      const nextWords =
        change.allowedHarnesses && change.allowedHarnesses.length > 0
          ? change.allowedHarnesses.map((id) => poolHarnessLabel(id)).join(", ")
          : "all compatible";
      return `widen which harnesses ${target} may run on from none allowed (invalid stored value) to ${nextWords}`;
    }
    return `Allowed harnesses for ${change.poolName}: ${formatPoolAssignAllowedHarnesses(change.allowedHarnesses)}`;
  }
  if (change.targetKind === "project") return projectScope(change);
  if (change.targetKind === "agent") {
    return `Agent ${change.targetId}${change.coversChildren ? " and its tasks" : ""}`;
  }
  if (change.targetKind === "spawn") {
    return change.coversChildren
      ? "The new teammate and its children (this chat stays as it is)"
      : "The new teammate only (this chat stays as it is)";
  }
  // The words the operator's own dialog uses for the same scope.
  return appliesToWords(change.coversChildren);
}

function projectScope(change: PoolAssignChange): string {
  return change.projectName ? `Project ${change.projectName}` : `Project ${change.targetId}`;
}

/** The pools the project allowed before, by name, when the ask carried them. */
export function poolAssignAllowedNames(change: PoolAssignChange): string[] {
  return (change.previousAllowedPools ?? []).map((id) => change.allowedPoolNames?.[id] ?? id);
}
