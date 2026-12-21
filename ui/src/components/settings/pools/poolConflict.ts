import {
  POOL_HARNESS_IDS,
  type AccountPool,
  type AccountPoolPlacement,
  type AccountPoolStrategy,
  type UpdateAccountPoolInput,
} from "@/gateway/accountPools";
import type { RoutingProfile } from "@/gateway/routingProfiles";
import { poolHarnessLabel, summarizePoolPlacement, summarizePoolStrategy } from "@/lib/accountPoolDisplay";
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

export type PoolConflictState = {
  poolId: string;
  beforePool: AccountPool;
  freshPool: AccountPool;
  attempt: PoolAttemptedEdit;
  serverMessage: string;
};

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
 * the new value passed to `onChangeAllowedHarnesses`.
 */
export function buildAllowedHarnessesAttempt(pool: AccountPool, next: string[] | null): PoolAttemptedEdit {
  if (next === null) {
    return { kind: "allowed-harnesses-reset" };
  }
  const prevSet = allowedHarnessesSetFor(pool);
  if (prevSet) {
    const nextSet = new Set(next);
    const added = next.filter((id) => !prevSet.has(id));
    const removed = [...prevSet].filter((id) => !nextSet.has(id));
    if (added.length === 1 && removed.length === 0) {
      return { kind: "allowed-harnesses-toggle", harnessId: added[0], enabled: true };
    }
    if (removed.length === 1 && added.length === 0) {
      return { kind: "allowed-harnesses-toggle", harnessId: removed[0], enabled: false };
    }
  }
  return { kind: "allowed-harnesses-set", harnesses: [...next] };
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
      return {
        canRedo: true,
        input: { ...base, ...attempt.patch },
        successMessage: `Saved ${attempt.patch.name ?? freshPool.name}.`,
      };
    }

    case "add-account": {
      if (freshPool.accountOrder.includes(attempt.accountId)) {
        return {
          canRedo: false,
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
      if (!freshOrder.includes(attempt.movedId)) {
        return {
          canRedo: false,
          reason: `${attempt.movedLabel} is no longer in ${freshPool.name}, so that move can't be redone.`,
        };
      }
      const withoutMoved = freshOrder.filter((id) => id !== attempt.movedId);
      const targetIndex = withoutMoved.indexOf(attempt.targetId);
      let insertAt: number;
      if (targetIndex !== -1) {
        // Dragging earlier places before the target; dragging later places after the target.
        insertAt = attempt.fromIndex > attempt.toIndex ? targetIndex : targetIndex + 1;
      } else {
        insertAt = Math.max(0, Math.min(attempt.toIndex, withoutMoved.length));
      }
      const nextOrder = [...withoutMoved.slice(0, insertAt), attempt.movedId, ...withoutMoved.slice(insertAt)];
      if (sameStringArray(nextOrder, freshOrder)) {
        return {
          canRedo: false,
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

    case "allowed-harnesses-set":
      return {
        canRedo: true,
        input: { ...base, allowedHarnesses: [...attempt.harnesses] },
        successMessage: `Updated allowed harnesses for ${freshPool.name}.`,
      };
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
