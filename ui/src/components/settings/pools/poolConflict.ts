import {
  POOL_HARNESS_IDS,
  type AccountPool,
  type AccountPoolPlacement,
  type AccountPoolStrategy,
  type PoolAllowedHarnessesPolicy,
  type PoolHarnessSignInRefView,
  type UpdateAccountPoolInput,
} from "@/gateway/accountPools";
import type { RoutingProfile } from "@/gateway/routingProfiles";
import {
  poolHarnessLabel,
  spliceReorderedAccountIds,
  summarizePoolPlacement,
  summarizePoolStrategy,
} from "@/lib/accountPoolDisplay";
import { ROUTING_KINDS, ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import type { PoolAdvancedPatch } from "./PoolAdvancedSection";

export type PoolAttemptedEdit =
  | {
      kind: "advanced";
      patch: PoolAdvancedPatch;
      toggledKind?: { kind: RoutingKind; enabled: boolean };
    }
  | {
      kind: "add-account";
      accountId: string;
      accountLabel: string;
      fromUnpooled?: boolean;
    }
  | {
      kind: "reorder";
      movedId: string;
      movedLabel: string;
      targetId: string;
      fromIndex: number;
      toIndex: number;
      /** Hidden IDs (such as routers or unknown IDs) that stay anchored at their original indices. */
      hiddenIds?: readonly string[];
    }
  | {
      kind: "add-sign-in";
      profileId: string;
      label: string;
    }
  | {
      kind: "remove-sign-in";
      profileId: string;
      label: string;
    }
  | {
      kind: "allowed-harnesses-reset";
    }
  | {
      kind: "allowed-harnesses-toggle";
      harnessId: string;
      enabled: boolean;
    }
  | {
      kind: "allowed-harnesses-set";
      harnesses: string[];
    };

/** One refused save: the pool as this person last had it, and as someone else had changed it by then. */
export type PoolRefusedRows = {
  beforePool: AccountPool;
  freshPool: AccountPool;
};

export type PoolConflictState = PoolRefusedRows & {
  poolId: string;
  /**
   * The refusals this banner already showed, oldest first. Each keeps its own pair of rows, so what the person saved
   * between two refusals is in neither comparison and is never listed as someone else's.
   */
  earlierRefusals?: PoolRefusedRows[];
  /** The change that was in flight when the server refused the save. */
  attempt: PoolAttemptedEdit;
  /** All unsaved changes in order (the refused change(s) plus any queued changes waiting behind it). */
  attempts?: PoolAttemptedEdit[];
  serverMessage: string;
};

export function conflictAttempts(conflict: Pick<PoolConflictState, "attempt" | "attempts">): PoolAttemptedEdit[] {
  return conflict.attempts && conflict.attempts.length > 0 ? [...conflict.attempts] : [conflict.attempt];
}

export function isAllowedHarnessesAttempt(attempt: PoolAttemptedEdit): boolean {
  return (
    attempt.kind === "allowed-harnesses-toggle" ||
    attempt.kind === "allowed-harnesses-reset" ||
    attempt.kind === "allowed-harnesses-set"
  );
}

export type PoolConflictFormatContext = {
  profiles: readonly Pick<RoutingProfile, "id" | "label">[];
  nameOfAccount: (profileId: string) => string | undefined;
  nameOfSignIn: (profileId: string) => string | undefined;
};

export type PoolRedoPlan =
  | {
      canRedo: true;
      input: UpdateAccountPoolInput;
      successMessage: string;
      /** When an unpooled account is added, clear it from `unpooledProfileIds` on success. */
      addedAccountId?: string;
    }
  | {
      canRedo: false;
      reason: string;
      /** True when the pool is already in the requested state, so a queue can skip it quietly. */
      alreadySatisfied?: boolean;
    };

function formatNameList(items: readonly string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function sameStrategy(a: AccountPoolStrategy, b: AccountPoolStrategy): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "profile" && b.kind === "profile") return a.profileId === b.profileId;
  if (a.kind === "auto" && b.kind === "auto") {
    const aModels = a.models ?? [];
    const bModels = b.models ?? [];
    return aModels.length === bModels.length && aModels.every((m, idx) => m === bModels[idx]);
  }
  return true;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function allowedHarnessesIdsFor(pool: AccountPool): string[] {
  const ids: string[] = [...POOL_HARNESS_IDS];
  if (pool.allowedHarnessesPolicy?.mode === "restricted") {
    for (const id of pool.allowedHarnessesPolicy.harnesses) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

function allowedHarnessesSetFor(pool: AccountPool): Set<string> | null {
  const policy = pool.allowedHarnessesPolicy;
  if (!policy) return null;
  if (policy.mode === "invalid") return null;
  if (policy.mode === "all-compatible") return new Set(allowedHarnessesIdsFor(pool));
  return new Set(policy.harnesses);
}

function formatAllowedPolicy(pool: AccountPool): string {
  const policy = pool.allowedHarnessesPolicy;
  if (!policy) return "All compatible";
  if (policy.mode === "all-compatible") return "All compatible";
  if (policy.mode === "invalid") return "Needs repair";
  return formatNameList(policy.harnesses.map((id) => poolHarnessLabel(id)));
}

function sameAllowedPolicy(a: AccountPool, b: AccountPool): boolean {
  const pa = a.allowedHarnessesPolicy;
  const pb = b.allowedHarnessesPolicy;
  if (!pa && !pb) return true;
  if (!pa || !pb || pa.mode !== pb.mode) return false;
  if (pa.mode === "invalid" && pb.mode === "invalid") return pa.reason === pb.reason;
  if (pa.mode === "restricted" && pb.mode === "restricted") {
    const sa = [...pa.harnesses].sort();
    const sb = [...pb.harnesses].sort();
    return sameStringArray(sa, sb);
  }
  return true;
}

function placementLabel(placement: AccountPoolPlacement | null | undefined): string {
  return placement ? summarizePoolPlacement(placement) : "Inherit install setting";
}

/**
 * Plain-English list of what changed between the pool row the person read and
 * the fresh row returned with `pool_conflict`.
 */
export function describePoolChanges(before: AccountPool, fresh: AccountPool, ctx: PoolConflictFormatContext): string[] {
  const changes: string[] = [];

  if (before.name !== fresh.name) {
    changes.push(`Name is now "${fresh.name}" (was "${before.name}").`);
  }

  const beforeAccounts = before.accountOrder;
  const freshAccounts = fresh.accountOrder;
  if (!sameStringArray(beforeAccounts, freshAccounts)) {
    const beforeSet = new Set(beforeAccounts);
    const freshSet = new Set(freshAccounts);
    const added = freshAccounts.filter((id) => !beforeSet.has(id));
    const removed = beforeAccounts.filter((id) => !freshSet.has(id));
    if (added.length > 0) {
      const names = added.map((id) => ctx.nameOfAccount(id) ?? id);
      changes.push(`Added ${formatNameList(names)}.`);
    }
    if (removed.length > 0) {
      const names = removed.map((id) => ctx.nameOfAccount(id) ?? id);
      changes.push(`Removed ${formatNameList(names)}.`);
    }
    if (added.length === 0 && removed.length === 0) {
      changes.push("Account order changed.");
    }
  }

  const beforeSignIns = (before.harnessSignIns ?? []).map((entry) => entry.profileId);
  const freshSignIns = (fresh.harnessSignIns ?? []).map((entry) => entry.profileId);
  if (!sameStringArray(beforeSignIns, freshSignIns)) {
    const beforeSet = new Set(beforeSignIns);
    const freshSet = new Set(freshSignIns);
    const added = freshSignIns.filter((id) => !beforeSet.has(id));
    const removed = beforeSignIns.filter((id) => !freshSet.has(id));
    if (added.length > 0) {
      const names = added.map((id) => ctx.nameOfSignIn(id) ?? id);
      changes.push(`Added harness sign-in ${formatNameList(names)}.`);
    }
    if (removed.length > 0) {
      const names = removed.map((id) => ctx.nameOfSignIn(id) ?? id);
      changes.push(`Removed harness sign-in ${formatNameList(names)}.`);
    }
    if (added.length === 0 && removed.length === 0) {
      changes.push("Harness sign-in order changed.");
    }
  }

  if (!sameAllowedPolicy(before, fresh)) {
    changes.push(`Allowed harnesses is now ${formatAllowedPolicy(fresh)}.`);
  }

  if (!sameStrategy(before.strategy, fresh.strategy)) {
    changes.push(`Routing strategy is now ${summarizePoolStrategy(fresh.strategy, ctx.profiles)}.`);
  }

  if (before.placement !== fresh.placement) {
    changes.push(`Account placement is now ${placementLabel(fresh.placement)}.`);
  }

  const beforeDisabled = before.disabledKinds ?? {};
  const freshDisabled = fresh.disabledKinds ?? {};
  const turnedOff: string[] = [];
  const turnedOn: string[] = [];
  for (const kind of ROUTING_KINDS) {
    const wasOff = beforeDisabled[kind] === true;
    const nowOff = freshDisabled[kind] === true;
    if (!wasOff && nowOff) turnedOff.push(ROUTING_KIND_LABELS[kind]);
    if (wasOff && !nowOff) turnedOn.push(ROUTING_KIND_LABELS[kind]);
  }
  if (turnedOff.length > 0) {
    changes.push(`Turned off ${formatNameList(turnedOff)}.`);
  }
  if (turnedOn.length > 0) {
    changes.push(`Turned on ${formatNameList(turnedOn)}.`);
  }

  if (fresh.revision === null) {
    changes.push("Some saved settings on this pool could not be read and need repair.");
  }

  return changes;
}

/** What someone else changed, over every refusal the banner stands for, in the order it happened. */
export function describeConflictChanges(
  conflict: Pick<PoolConflictState, "beforePool" | "freshPool" | "earlierRefusals">,
  ctx: PoolConflictFormatContext,
): string[] {
  const refusals: PoolRefusedRows[] = [...(conflict.earlierRefusals ?? []), conflict];
  return [...new Set(refusals.flatMap((rows) => describePoolChanges(rows.beforePool, rows.freshPool, ctx)))];
}

/** Plain-English description of the change the person tried to save. */
export function describeAttemptedEdit(
  attempt: PoolAttemptedEdit,
  poolName: string,
  ctx: Pick<PoolConflictFormatContext, "profiles">,
): string {
  switch (attempt.kind) {
    case "advanced": {
      if (attempt.patch.name !== undefined) {
        return `Rename pool to "${attempt.patch.name}".`;
      }
      if (attempt.patch.strategy !== undefined) {
        return `Change routing strategy to ${summarizePoolStrategy(attempt.patch.strategy, ctx.profiles)}.`;
      }
      if (attempt.patch.placement !== undefined) {
        return `Change account placement to ${placementLabel(attempt.patch.placement)}.`;
      }
      if (attempt.toggledKind) {
        const label = ROUTING_KIND_LABELS[attempt.toggledKind.kind];
        return attempt.toggledKind.enabled ? `Turn on ${label}.` : `Turn off ${label}.`;
      }
      return `Update settings for ${poolName}.`;
    }
    case "add-account":
      return `Add ${attempt.accountLabel} to ${poolName}.`;
    case "reorder":
      return `Move ${attempt.movedLabel} to position ${attempt.toIndex + 1}.`;
    case "add-sign-in":
      return `Add sign-in ${attempt.label} to ${poolName}.`;
    case "remove-sign-in":
      return `Remove sign-in ${attempt.label} from ${poolName}.`;
    case "allowed-harnesses-reset":
      return `Reset allowed harnesses to all compatible.`;
    case "allowed-harnesses-toggle": {
      const label = poolHarnessLabel(attempt.harnessId);
      return attempt.enabled ? `Allow ${label} in ${poolName}.` : `Block ${label} in ${poolName}.`;
    }
    case "allowed-harnesses-set":
      return `Set allowed harnesses to ${formatNameList(attempt.harnesses.map((id) => poolHarnessLabel(id)))}.`;
  }
}

/**
 * Derive the single capability switch toggled between `before` and `after`, when
 * exactly one capability changed.
 */
export function detectSingleKindToggle(
  before: Partial<Record<RoutingKind, true>> | undefined,
  after: Partial<Record<RoutingKind, true>> | undefined,
): { kind: RoutingKind; enabled: boolean } | undefined {
  const prev = before ?? {};
  const next = after ?? {};
  let found: { kind: RoutingKind; enabled: boolean } | undefined;
  for (const kind of ROUTING_KINDS) {
    const wasOff = prev[kind] === true;
    const nowOff = next[kind] === true;
    if (wasOff === nowOff) continue;
    if (found) return undefined;
    found = { kind, enabled: !nowOff };
  }
  return found;
}

/**
 * Derive the exact allowed-harnesses intent from the previous pool policy and
 * the new value passed to `onChangeAllowedHarnesses`. `null` (all compatible) is
 * also what switching the last blocked harness back on sends: that is kept as the
 * one switch it was, so a Redo never lifts a block someone else made meanwhile.
 */
export function buildAllowedHarnessesAttempt(pool: AccountPool, next: string[] | null): PoolAttemptedEdit {
  const prevSet = allowedHarnessesSetFor(pool);
  if (prevSet) {
    const nextIds = next ?? allowedHarnessesIdsFor(pool);
    const nextSet = new Set(nextIds);
    const added = nextIds.filter((id) => !prevSet.has(id));
    const removed = [...prevSet].filter((id) => !nextSet.has(id));
    if (added.length === 1 && removed.length === 0) {
      return { kind: "allowed-harnesses-toggle", harnessId: added[0], enabled: true };
    }
    if (removed.length === 1 && added.length === 0) {
      return { kind: "allowed-harnesses-toggle", harnessId: removed[0], enabled: false };
    }
  }
  return next === null
    ? { kind: "allowed-harnesses-reset" }
    : { kind: "allowed-harnesses-set", harnesses: [...next] };
}

/** Plain-English summary of one or more unsaved changes (for error and post-unmount notices). */
export function describeUnsavedAttempts(
  attempts: readonly PoolAttemptedEdit[],
  poolName: string,
  ctx: Pick<PoolConflictFormatContext, "profiles">,
): string {
  const parts = attempts
    .map((attempt) => describeAttemptedEdit(attempt, poolName, ctx).replace(/\.$/, ""))
    .filter((text) => text.length > 0);
  return formatNameList(parts);
}

function sameDisabledKinds(
  a: Partial<Record<RoutingKind, true>> | undefined,
  b: Partial<Record<RoutingKind, true>> | undefined,
): boolean {
  const recA = a ?? {};
  const recB = b ?? {};
  return ROUTING_KINDS.every((kind) => (recA[kind] === true) === (recB[kind] === true));
}

function computeReorderedAccountOrder(
  freshOrder: readonly string[],
  attempt: Extract<PoolAttemptedEdit, { kind: "reorder" }>,
): string[] | null {
  if (!freshOrder.includes(attempt.movedId)) return null;
  const hiddenSet = new Set(attempt.hiddenIds ?? []);
  const movable = hiddenSet.size > 0 ? freshOrder.filter((id) => !hiddenSet.has(id)) : [...freshOrder];
  if (!movable.includes(attempt.movedId)) return null;
  const withoutMoved = movable.filter((id) => id !== attempt.movedId);
  const targetIndex = withoutMoved.indexOf(attempt.targetId);
  let insertAt: number;
  if (targetIndex !== -1) {
    // Dragging earlier places before the target; dragging later places after the target.
    insertAt = attempt.fromIndex > attempt.toIndex ? targetIndex : targetIndex + 1;
  } else {
    insertAt = Math.max(0, Math.min(attempt.toIndex, withoutMoved.length));
  }
  const reorderedMovable = [...withoutMoved.slice(0, insertAt), attempt.movedId, ...withoutMoved.slice(insertAt)];
  return hiddenSet.size > 0 ? spliceReorderedAccountIds(freshOrder, reorderedMovable) : reorderedMovable;
}

/**
 * Apply a single attempted edit to a pool snapshot for immediate optimistic UI
 * display and multi-change Redo simulation.
 */
export function applyAttemptToPool(
  pool: AccountPool,
  attempt: PoolAttemptedEdit,
  lookup?: { signInFor?: (profileId: string) => PoolHarnessSignInRefView | undefined },
): AccountPool {
  switch (attempt.kind) {
    case "advanced": {
      if (attempt.toggledKind) {
        const nextDisabled: Partial<Record<RoutingKind, true>> = { ...pool.disabledKinds };
        if (attempt.toggledKind.enabled) delete nextDisabled[attempt.toggledKind.kind];
        else nextDisabled[attempt.toggledKind.kind] = true;
        return {
          ...pool,
          disabledKinds: Object.keys(nextDisabled).length > 0 ? nextDisabled : undefined,
        };
      }
      const next: AccountPool = { ...pool };
      if (attempt.patch.name !== undefined) next.name = attempt.patch.name;
      if (attempt.patch.strategy !== undefined) next.strategy = attempt.patch.strategy;
      if (attempt.patch.placement !== undefined) next.placement = attempt.patch.placement ?? undefined;
      if (attempt.patch.disabledKinds !== undefined) {
        const cleaned: Partial<Record<RoutingKind, true>> = {};
        for (const kind of ROUTING_KINDS) {
          if (attempt.patch.disabledKinds[kind] === true) cleaned[kind] = true;
        }
        next.disabledKinds = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      }
      return next;
    }

    case "add-account": {
      if (pool.accountOrder.includes(attempt.accountId)) return pool;
      return {
        ...pool,
        accountOrder: [...pool.accountOrder, attempt.accountId],
        accountCount: pool.accountCount + 1,
      };
    }

    case "reorder": {
      const nextOrder = computeReorderedAccountOrder(pool.accountOrder, attempt);
      if (!nextOrder) return pool;
      return { ...pool, accountOrder: nextOrder };
    }

    case "add-sign-in": {
      const current = pool.harnessSignIns ?? [];
      if (current.some((entry) => entry.profileId === attempt.profileId)) return pool;
      const entry: PoolHarnessSignInRefView = lookup?.signInFor?.(attempt.profileId) ?? {
        profileId: attempt.profileId,
        provider: "",
        nodeId: "",
        status: "signed-in",
        available: true,
      };
      return { ...pool, harnessSignIns: [...current, entry] };
    }

    case "remove-sign-in": {
      const current = pool.harnessSignIns ?? [];
      if (!current.some((entry) => entry.profileId === attempt.profileId)) return pool;
      return {
        ...pool,
        harnessSignIns: current.filter((entry) => entry.profileId !== attempt.profileId),
      };
    }

    case "allowed-harnesses-reset":
      return { ...pool, allowedHarnessesPolicy: { mode: "all-compatible" } };

    case "allowed-harnesses-toggle": {
      if (pool.allowedHarnessesPolicy?.mode === "invalid") return pool;
      const allIds = allowedHarnessesIdsFor(pool);
      if (!allIds.includes(attempt.harnessId)) allIds.push(attempt.harnessId);
      const currentSet = allowedHarnessesSetFor(pool) ?? new Set(allIds);
      const nextSet = new Set(currentSet);
      if (attempt.enabled) nextSet.add(attempt.harnessId);
      else nextSet.delete(attempt.harnessId);
      if (nextSet.size === 0) return pool;
      const allEnabled = allIds.every((id) => nextSet.has(id));
      return {
        ...pool,
        allowedHarnessesPolicy: allEnabled
          ? { mode: "all-compatible" }
          : { mode: "restricted", harnesses: allIds.filter((id) => nextSet.has(id)) },
      };
    }

    case "allowed-harnesses-set": {
      if (attempt.harnesses.length === 0) return pool;
      const allIds = allowedHarnessesIdsFor(pool);
      for (const id of attempt.harnesses) {
        if (!allIds.includes(id)) allIds.push(id);
      }
      const nextSet = new Set(attempt.harnesses);
      const allEnabled = allIds.every((id) => nextSet.has(id));
      return {
        ...pool,
        allowedHarnessesPolicy: allEnabled
          ? { mode: "all-compatible" }
          : { mode: "restricted", harnesses: [...attempt.harnesses] },
      };
    }
  }
}

export type ConflictRedoEvaluation = {
  applicableCount: number;
  blockedReasons: string[];
  alreadyDoneReasons: string[];
};

/**
 * Simulate applying every unsaved change in order onto `freshPool` so the
 * conflict banner can tell whether Redo has anything to save and name any
 * change that can no longer be applied.
 */
export function evaluateConflictRedo(
  freshPool: AccountPool,
  attempts: readonly PoolAttemptedEdit[],
): ConflictRedoEvaluation {
  let simPool = freshPool;
  let applicableCount = 0;
  const blockedReasons: string[] = [];
  const alreadyDoneReasons: string[] = [];
  const seenBlocked = new Set<string>();
  const seenAlready = new Set<string>();

  for (const attempt of attempts) {
    const plan = planRedoOnFreshPool(simPool, attempt);
    if (plan.canRedo) {
      applicableCount += 1;
      simPool = applyAttemptToPool(simPool, attempt);
    } else if (plan.canRedo === false) {
      if (plan.alreadySatisfied) {
        if (!seenAlready.has(plan.reason)) {
          seenAlready.add(plan.reason);
          alreadyDoneReasons.push(plan.reason);
        }
      } else if (!seenBlocked.has(plan.reason)) {
        seenBlocked.add(plan.reason);
        blockedReasons.push(plan.reason);
      }
    }
  }

  return { applicableCount, blockedReasons, alreadyDoneReasons };
}

/**
 * Build the one-click Redo `pools.update` payload on top of `freshPool`,
 * carrying `freshPool.revision` as `expectedRevision` and preserving any
 * concurrent changes made by someone else.
 */
export function planRedoOnFreshPool(freshPool: AccountPool, attempt: PoolAttemptedEdit): PoolRedoPlan {
  if (freshPool.revision === null) {
    return {
      canRedo: false,
      reason: `${freshPool.name} has saved settings that could not be read and needs repair before saving.`,
    };
  }
  const expectedRevision = typeof freshPool.revision === "string" ? freshPool.revision : undefined;
  const base = {
    id: freshPool.id,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };

  switch (attempt.kind) {
    case "advanced": {
      if (attempt.toggledKind) {
        const currentlyOff = freshPool.disabledKinds?.[attempt.toggledKind.kind] === true;
        const wantOff = !attempt.toggledKind.enabled;
        if (currentlyOff === wantOff) {
          const label = ROUTING_KIND_LABELS[attempt.toggledKind.kind];
          return {
            canRedo: false,
            alreadySatisfied: true,
            reason: `${label} is already ${attempt.toggledKind.enabled ? "on" : "off"} in ${freshPool.name}.`,
          };
        }
        const nextDisabled: Partial<Record<RoutingKind, true>> = {
          ...freshPool.disabledKinds,
        };
        if (attempt.toggledKind.enabled) delete nextDisabled[attempt.toggledKind.kind];
        else nextDisabled[attempt.toggledKind.kind] = true;
        return {
          canRedo: true,
          input: { ...base, disabledKinds: nextDisabled },
          successMessage: `Saved ${freshPool.name}.`,
        };
      }
      const patch = attempt.patch;
      const nameMatches = patch.name === undefined || freshPool.name === patch.name;
      const strategyMatches = patch.strategy === undefined || sameStrategy(freshPool.strategy, patch.strategy);
      const placementMatches =
        patch.placement === undefined || (freshPool.placement ?? null) === (patch.placement ?? null);
      const disabledMatches =
        patch.disabledKinds === undefined || sameDisabledKinds(freshPool.disabledKinds, patch.disabledKinds);
      if (nameMatches && strategyMatches && placementMatches && disabledMatches) {
        const reason =
          patch.name !== undefined
            ? `Pool is already named "${freshPool.name}".`
            : patch.placement !== undefined
              ? `Account placement is already ${placementLabel(patch.placement)} on ${freshPool.name}.`
              : `${freshPool.name} already has that setting.`;
        return {
          canRedo: false,
          alreadySatisfied: true,
          reason,
        };
      }
      return {
        canRedo: true,
        input: { ...base, ...patch },
        successMessage: `Saved ${patch.name ?? freshPool.name}.`,
      };
    }

    case "add-account": {
      if (freshPool.accountOrder.includes(attempt.accountId)) {
        return {
          canRedo: false,
          alreadySatisfied: true,
          reason: `${attempt.accountLabel} is already in ${freshPool.name}.`,
        };
      }
      return {
        canRedo: true,
        input: {
          ...base,
          accountOrder: [...freshPool.accountOrder, attempt.accountId],
        },
        successMessage: `Added ${attempt.accountLabel} to ${freshPool.name}.`,
        addedAccountId: attempt.accountId,
      };
    }

    case "reorder": {
      const freshOrder = freshPool.accountOrder;
      const nextOrder = computeReorderedAccountOrder(freshOrder, attempt);
      if (!nextOrder) {
        return {
          canRedo: false,
          reason: `${attempt.movedLabel} is no longer in ${freshPool.name}, so that move can't be redone.`,
        };
      }
      if (sameStringArray(nextOrder, freshOrder)) {
        return {
          canRedo: false,
          alreadySatisfied: true,
          reason: `${attempt.movedLabel} is already in that position in ${freshPool.name}.`,
        };
      }
      return {
        canRedo: true,
        input: {
          ...base,
          accountOrder: nextOrder,
        },
        successMessage: freshPool.isDefault ? "Account order saved." : `${freshPool.name} order saved.`,
      };
    }

    case "add-sign-in": {
      const currentRefs = (freshPool.harnessSignIns ?? []).map((entry) => entry.profileId);
      if (currentRefs.includes(attempt.profileId)) {
        return {
          canRedo: false,
          alreadySatisfied: true,
          reason: `${attempt.label} is already in ${freshPool.name}.`,
        };
      }
      return {
        canRedo: true,
        input: {
          ...base,
          harnessSignInRefs: [...currentRefs, attempt.profileId],
        },
        successMessage: `Added sign-in to ${freshPool.name}.`,
      };
    }

    case "remove-sign-in": {
      const currentRefs = (freshPool.harnessSignIns ?? []).map((entry) => entry.profileId);
      if (!currentRefs.includes(attempt.profileId)) {
        return {
          canRedo: false,
          reason: `${attempt.label} is no longer in ${freshPool.name}.`,
        };
      }
      const remaining = currentRefs.filter((id) => id !== attempt.profileId);
      return {
        canRedo: true,
        input: {
          ...base,
          harnessSignInRefs: remaining.length > 0 ? remaining : null,
        },
        successMessage: `Removed sign-in from ${freshPool.name}. The computer stays signed in.`,
      };
    }

    case "allowed-harnesses-reset": {
      if (freshPool.allowedHarnessesPolicy?.mode === "all-compatible") {
        return {
          canRedo: false,
          alreadySatisfied: true,
          reason: `${freshPool.name} already allows all compatible harnesses.`,
        };
      }
      return {
        canRedo: true,
        input: { ...base, allowedHarnesses: null },
        successMessage: `Allowed all compatible harnesses in ${freshPool.name}.`,
      };
    }

    case "allowed-harnesses-toggle": {
      if (freshPool.allowedHarnessesPolicy?.mode === "invalid") {
        return {
          canRedo: false,
          reason: `Allowed harnesses for ${freshPool.name} could not be read and needs repair first.`,
        };
      }
      const allIds = allowedHarnessesIdsFor(freshPool);
      if (!allIds.includes(attempt.harnessId)) allIds.push(attempt.harnessId);
      const currentSet = allowedHarnessesSetFor(freshPool) ?? new Set(allIds);
      const nextSet = new Set(currentSet);
      if (attempt.enabled) nextSet.add(attempt.harnessId);
      else nextSet.delete(attempt.harnessId);

      const harnessLabel = poolHarnessLabel(attempt.harnessId);
      if (nextSet.size === 0) {
        return {
          canRedo: false,
          reason: `At least one harness must stay allowed in ${freshPool.name}.`,
        };
      }
      if (nextSet.size === currentSet.size && [...nextSet].every((id) => currentSet.has(id))) {
        return {
          canRedo: false,
          alreadySatisfied: true,
          reason: `${harnessLabel} is already ${attempt.enabled ? "allowed" : "blocked"} in ${freshPool.name}.`,
        };
      }
      const allEnabled = allIds.every((id) => nextSet.has(id));
      return {
        canRedo: true,
        input: {
          ...base,
          allowedHarnesses: allEnabled ? null : allIds.filter((id) => nextSet.has(id)),
        },
        successMessage: allEnabled
          ? `Allowed all compatible harnesses in ${freshPool.name}.`
          : `Updated allowed harnesses for ${freshPool.name}.`,
      };
    }

    case "allowed-harnesses-set": {
      if (attempt.harnesses.length === 0) {
        return {
          canRedo: false,
          reason: `At least one harness must stay allowed in ${freshPool.name}.`,
        };
      }
      const allIds = allowedHarnessesIdsFor(freshPool);
      const nextSet = new Set(attempt.harnesses);
      const allEnabled = allIds.every((id) => nextSet.has(id));
      const targetPolicy: PoolAllowedHarnessesPolicy = allEnabled
        ? { mode: "all-compatible" }
        : { mode: "restricted", harnesses: [...attempt.harnesses] };
      if (sameAllowedPolicy(freshPool, { ...freshPool, allowedHarnessesPolicy: targetPolicy })) {
        return {
          canRedo: false,
          alreadySatisfied: true,
          reason: `Allowed harnesses for ${freshPool.name} already match that choice.`,
        };
      }
      return {
        canRedo: true,
        input: { ...base, allowedHarnesses: allEnabled ? null : [...attempt.harnesses] },
        successMessage: allEnabled
          ? `Allowed all compatible harnesses in ${freshPool.name}.`
          : `Updated allowed harnesses for ${freshPool.name}.`,
      };
    }
  }
}

export type PoolRepairKind = "allowed-harnesses" | "harness-sign-ins" | "legacy-columns";

export type PoolRepairPlan = {
  kind: PoolRepairKind;
  /** Repair call payload: strictly omits `expectedRevision` and never combines with other edits. */
  input: UpdateAccountPoolInput;
  buttonLabel: string;
  description: string;
  reason?: string;
  readableSignIns?: Array<{ profileId: string; label: string }>;
  writtenAccounts?: Array<{ id: string; label: string }>;
  writtenSettings?: {
    strategy: string;
    placement: string;
    disabledKinds: string[];
  };
};

/**
 * Choose the single repair write for a pool whose `revision` is `null`, based on
 * what the row reports as broken (`allowedHarnessesError`, `harnessSignInRefsError`,
 * or older legacy columns). Always omits `expectedRevision`.
 *
 * - `allowed-harnesses`: resets to `null` (all compatible).
 * - `harness-sign-ins`: resends readable entries when any exist (the runtime writes
 *   them over a read error), or `null` when none are readable.
 * - `legacy-columns`: explicitly sends all four older fields (`accountOrder`,
 *   `disabledKinds`, `strategy`, `placement`) exactly as the row shows them; never
 *   sends `{ id }` alone.
 */
export function planNullRevisionRepair(
  pool: AccountPool,
  formatContext?: Partial<PoolConflictFormatContext>,
): PoolRepairPlan {
  const allowedError =
    pool.allowedHarnessesError ??
    (pool.allowedHarnessesPolicy?.mode === "invalid" ? pool.allowedHarnessesPolicy.reason : undefined);
  if (allowedError) {
    return {
      kind: "allowed-harnesses",
      input: { id: pool.id, allowedHarnesses: null },
      buttonLabel: "Reset allowed harnesses to all compatible",
      description: `Allowed harnesses for ${pool.name} could not be read, so no harness can use this pool until repaired. Resetting widens the pool to all compatible harnesses.`,
      reason: allowedError,
    };
  }

  if (pool.harnessSignInRefsError) {
    const readableSignIns = (pool.harnessSignIns ?? []).map((entry) => ({
      profileId: entry.profileId,
      label:
        formatContext?.nameOfSignIn?.(entry.profileId) ??
        (entry.home ? `~/${entry.home}` : entry.nodeId || entry.profileId),
    }));
    const readableIds = readableSignIns.map((entry) => entry.profileId);
    if (readableIds.length > 0) {
      return {
        kind: "harness-sign-ins",
        input: { id: pool.id, harnessSignInRefs: readableIds },
        buttonLabel: "Keep readable sign-ins",
        description: `Stored harness sign-ins for ${pool.name} could not be read completely. Saving keeps the readable sign-ins shown below and drops unreadable entries without signing out any computer.`,
        reason: pool.harnessSignInRefsError,
        readableSignIns,
      };
    }
    return {
      kind: "harness-sign-ins",
      input: { id: pool.id, harnessSignInRefs: null },
      buttonLabel: "Clear harness sign-ins list",
      description: `Stored harness sign-ins for ${pool.name} could not be read. Clearing the list repairs the stored entry so you can add sign-ins back without signing out any computer.`,
      reason: pool.harnessSignInRefsError,
      readableSignIns,
    };
  }

  const disabledKindsList: RoutingKind[] = [];
  const disabledKindsRecord: Partial<Record<RoutingKind, true>> = {};
  for (const kind of ROUTING_KINDS) {
    if (pool.disabledKinds?.[kind] === true) {
      disabledKindsList.push(kind);
      disabledKindsRecord[kind] = true;
    }
  }
  const writtenAccounts = pool.accountOrder.map((id) => ({
    id,
    label: formatContext?.nameOfAccount?.(id) ?? id,
  }));

  return {
    kind: "legacy-columns",
    input: {
      id: pool.id,
      accountOrder: [...pool.accountOrder],
      disabledKinds: disabledKindsList.length > 0 ? disabledKindsRecord : null,
      strategy: pool.strategy,
      placement: pool.placement ?? null,
    },
    buttonLabel: "Save shown settings",
    description: `Some saved settings for ${pool.name} couldn't be read. Arc is already using this pool as shown here; saving stores it as shown.`,
    writtenAccounts,
    writtenSettings: {
      strategy: summarizePoolStrategy(pool.strategy, formatContext?.profiles ?? []),
      placement: placementLabel(pool.placement),
      disabledKinds: disabledKindsList.map((kind) => ROUTING_KIND_LABELS[kind]),
    },
  };
}
