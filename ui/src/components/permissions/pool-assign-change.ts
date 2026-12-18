/**
 * A `pool-assign` permission request's change, as the card reads it off the wire: an agent asks to use or assign an
 * account pool outside its project's allowed pools, bind an agent's default pool, set a project's pools, a pool's
 * placement, or the install's placement stop (`runtime/src/canon/permission-requests-pool-assign.ts`). The card draws it in `PoolAssignTerms`, with the same facts
 * block the operator's own cross-payer dialog uses.
 */

import { appliesToWords } from "@/components/pools/pool-chooser-model";
import { parseAccountPoolPlacement, type AccountPoolPlacement } from "@/gateway/accountPools";
import { summarizePoolPlacement } from "@/lib/accountPoolDisplay";

export interface PoolAssignChange {
  kind: "pool-assign";
  poolId: string;
  poolName: string;
  /** Who pays, one line, as the runtime wrote it. */
  payerSummary: string;
  targetKind: "session" | "spawn" | "agent" | "project" | "placement" | "placement-stop";
  targetId: string;
  /** Whether approval covers the task's delegated children too. */
  coversChildren: boolean;
  /** Placement scope only: target placement strategy (`null` clears to inherit install setting). */
  placement?: AccountPoolPlacement | null;
  /** Placement-stop scope only: percent left at which an account takes no new session (`null`: the default). */
  stopPercentLeft?: number | null;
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
    raw.targetKind === "placement-stop"
      ? raw.targetKind
      : undefined;
  if (!poolId || !poolName || !payerSummary || !targetId || !targetKind || typeof raw.coversChildren !== "boolean") {
    return undefined;
  }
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
    ...(placement !== undefined ? { placement } : {}),
    ...(stopPercentLeft !== undefined ? { stopPercentLeft } : {}),
    ...(projectName ? { projectName } : {}),
    ...(previous && previous.length > 0 ? { previousAllowedPools: previous } : {}),
    ...(allowedPoolNames ? { allowedPoolNames } : {}),
  };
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
