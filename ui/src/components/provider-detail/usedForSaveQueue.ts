import { useEffect, useState } from "react";
import { usedForReadOrder, type AccountPlace, type UsedForAnswer, type UsedForShownBilling } from "@/gateway/accountUsedFor";
import type { RoutingKind } from "@/lib/provider-kinds";

export type UsedForPreSendCheck =
  | { ok: true; freshAnswer?: UsedForAnswer }
  | { ok: false; reason: "can_bill" | "already_on" | "read_failed"; freshAnswer?: UsedForAnswer };

export interface QueuedUsedForWrite {
  kind: RoutingKind;
  place: AccountPlace;
  /** The billing phrase shown when confirmed, or `"not_asked"` when queued without a question. */
  shown?: UsedForShownBilling;
  onSwitch: (kind: RoutingKind, place: AccountPlace, shown?: UsedForShownBilling) => Promise<void>;
  /** True when queued via the paid-extra "Allow" action. */
  fromAllowAll?: boolean;
  /** The runtime already has this kind on as this write asks, used only to cancel a waiting switch-off when switched back on. */
  serverRoutable?: boolean;
  /**
   * This switch-on also answers which of the key's models may be used, so one with another `shown` is another answer:
   * it never stands in for this one, and a waiting switch-off stays between the two, so the last answer is what holds.
   */
  saysWhichModels?: true;
  /** The `UsedForAnswer` reference held on screen when this write was enqueued. */
  baseAnswer?: UsedForAnswer;
  /** Re-reads the account's uses before sending an unconfirmed switch-on so a use that can now bill is never saved without a yes. */
  verifyBeforeSend?: () => Promise<UsedForPreSendCheck>;
  /** Called when `verifyBeforeSend` stops the write after the queue snapshot updates. */
  onPreSendBlocked?: (result: {
    reason: "can_bill" | "already_on" | "read_failed";
    freshAnswer?: UsedForAnswer;
  }) => void;
}

export interface AccountUsedForQueueSnapshot {
  /** Optimistic `on` state per kind for every write currently in flight or waiting in this account's queue. */
  desiredByKind: ReadonlyMap<RoutingKind, boolean>;
  /** True while a paid-extra "Allow" batch has a write in flight or waiting in this account's queue. */
  allowingPaidExtra: boolean;
  /** True while this account has any write in flight or waiting in the queue. */
  busy: boolean;
  /** Count of completed `onSwitch` calls for this account, so reopened windows know a save ran. */
  completedWrites: number;
  /** Fresher `UsedForAnswer` fetched by a pre-send check while the page still holds `baseAnswer` (`null` until the section next mounts). */
  freshOverride: { baseAnswer: UsedForAnswer | null; fresh: UsedForAnswer } | null;
}

const EMPTY_SNAPSHOT: AccountUsedForQueueSnapshot = {
  desiredByKind: new Map(),
  allowingPaidExtra: false,
  busy: false,
  completedWrites: 0,
  freshOverride: null,
};

type AccountQueueState = {
  inFlight: QueuedUsedForWrite | null;
  pending: QueuedUsedForWrite[];
  draining: boolean;
  completedWrites: number;
  mountedSections: number;
  awaitingPropSyncAfterWrite: boolean;
  latestPropAnswer: UsedForAnswer | null;
  freshOverride: { baseAnswer: UsedForAnswer | null; fresh: UsedForAnswer } | null;
  snapshot: AccountUsedForQueueSnapshot;
  listeners: Set<() => void>;
};

/**
 * Per-account module-scoped save queues for `UsedForSection`.
 *
 * Keeping the queue outside component state ensures closing the account window
 * or switching to another account never drops a confirmed click or writes it to
 * the wrong account, while keeping each account's writes strictly serialized.
 */
const queuesByProfile = new Map<string, AccountQueueState>();

function buildSnapshot(state: AccountQueueState): AccountUsedForQueueSnapshot {
  if (!state.inFlight && state.pending.length === 0 && !state.freshOverride && state.completedWrites === 0) {
    return EMPTY_SNAPSHOT;
  }
  const desired = new Map<RoutingKind, boolean>();
  let allowingPaidExtra = false;
  if (state.inFlight) {
    desired.set(state.inFlight.kind, state.inFlight.place === "routable");
    if (state.inFlight.fromAllowAll) allowingPaidExtra = true;
  }
  for (const item of state.pending) {
    desired.set(item.kind, item.place === "routable");
    if (item.fromAllowAll) allowingPaidExtra = true;
  }
  return {
    desiredByKind: desired,
    allowingPaidExtra,
    busy: Boolean(state.inFlight || state.pending.length > 0),
    completedWrites: state.completedWrites,
    freshOverride: state.freshOverride,
  };
}

function getOrCreateQueue(profileId: string): AccountQueueState {
  let state = queuesByProfile.get(profileId);
  if (!state) {
    state = {
      inFlight: null,
      pending: [],
      draining: false,
      completedWrites: 0,
      mountedSections: 0,
      awaitingPropSyncAfterWrite: false,
      latestPropAnswer: null,
      freshOverride: null,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
    };
    queuesByProfile.set(profileId, state);
  }
  return state;
}

function canDeleteQueue(state: AccountQueueState): boolean {
  return (
    !state.draining &&
    !state.inFlight &&
    state.pending.length === 0 &&
    !state.freshOverride &&
    state.mountedSections === 0 &&
    state.listeners.size === 0
  );
}

function notifyQueue(profileId: string, state: AccountQueueState): void {
  state.snapshot = buildSnapshot(state);
  for (const listener of Array.from(state.listeners)) {
    listener();
  }
  if (canDeleteQueue(state)) {
    queuesByProfile.delete(profileId);
  }
}

/** Track whether a `UsedForSection` is currently mounted for `profileId`. */
export function registerUsedForSectionMount(profileId: string): () => void {
  if (!profileId) return () => {};
  const state = getOrCreateQueue(profileId);
  state.mountedSections += 1;
  return () => {
    state.mountedSections = Math.max(0, state.mountedSections - 1);
    if (canDeleteQueue(state)) {
      queuesByProfile.delete(profileId);
    }
  };
}

/**
 * Whether a kept pre-send check answer is still fresher than the page's current `answer`.
 * When both answers came from `readUsedFor`, request-start order decides directly so an older
 * pre-send answer never hides a newer runtime answer; otherwise falls back to reference matching.
 */
export function isFreshOverrideActive(
  override: { baseAnswer: UsedForAnswer | null; fresh: UsedForAnswer } | null | undefined,
  answer: UsedForAnswer,
): boolean {
  if (!override) return false;
  const overrideOrder = usedForReadOrder(override.fresh);
  const answerOrder = usedForReadOrder(answer);
  if (overrideOrder !== undefined && answerOrder !== undefined) {
    return overrideOrder > answerOrder;
  }
  return override.baseAnswer === null || override.baseAnswer === answer;
}

/**
 * Track the latest `UsedForAnswer` prop rendered for `profileId`.
 * Clears any kept pre-send override once a runtime answer asked for after it arrives (or, for
 * unsequenced answers, binds an unbound override to the first rendered prop and clears on change).
 */
export function syncUsedForPropAnswer(profileId: string, answer: UsedForAnswer): void {
  const state = queuesByProfile.get(profileId);
  if (!state) return;
  if (state.latestPropAnswer !== answer) {
    state.awaitingPropSyncAfterWrite = false;
  }
  state.latestPropAnswer = answer;
  if (!state.freshOverride) return;
  const overrideOrder = usedForReadOrder(state.freshOverride.fresh);
  const answerOrder = usedForReadOrder(answer);
  if (overrideOrder !== undefined && answerOrder !== undefined) {
    if (answerOrder >= overrideOrder) {
      state.freshOverride = null;
      notifyQueue(profileId, state);
    }
    return;
  }
  if (state.freshOverride.baseAnswer === null) {
    state.freshOverride = { baseAnswer: answer, fresh: state.freshOverride.fresh };
    notifyQueue(profileId, state);
    return;
  }
  if (state.freshOverride.baseAnswer !== answer) {
    state.freshOverride = null;
    notifyQueue(profileId, state);
  }
}

async function drainQueue(profileId: string, state: AccountQueueState): Promise<void> {
  if (state.draining) return;
  state.draining = true;
  try {
    while (state.pending.length > 0) {
      const next = state.pending.shift()!;
      state.inFlight = next;
      notifyQueue(profileId, state);
      let blocked: { reason: "can_bill" | "already_on" | "read_failed"; freshAnswer?: UsedForAnswer } | null = null;
      try {
        if (next.verifyBeforeSend) {
          const check = await next.verifyBeforeSend();
          // `=== false`: ui/ compiles without strictNullChecks, where `!check.ok` does not narrow.
          if (check.ok === false) {
            if (check.freshAnswer) {
              // When no section for this account is mounted (or a just-finished write's prop hasn't synced yet),
              // leave `baseAnswer` unbound so the override binds to the first answer the section renders next.
              const baseAnswer =
                state.mountedSections > 0 && !state.awaitingPropSyncAfterWrite
                  ? (state.latestPropAnswer ?? next.baseAnswer ?? null)
                  : null;
              state.freshOverride = { baseAnswer, fresh: check.freshAnswer };
            }
            blocked = { reason: check.reason, freshAnswer: check.freshAnswer };
          }
        }
        if (!blocked) {
          const answerBeforeWrite = state.latestPropAnswer;
          await next.onSwitch(next.kind, next.place, next.shown);
          state.completedWrites += 1;
          state.freshOverride = null;
          state.awaitingPropSyncAfterWrite =
            state.mountedSections > 0 && state.latestPropAnswer === answerBeforeWrite;
        }
      } catch {
        // `switchUse` reports its own errors and re-reads the account; even if another caller's
        // `onSwitch` throws, continue draining the remaining confirmed writes for this account.
      } finally {
        state.inFlight = null;
        notifyQueue(profileId, state);
      }
      if (blocked) {
        // Notify after updating the queue snapshot so the page shows the fresh answer before the message appears.
        next.onPreSendBlocked?.(blocked);
      }
    }
  } finally {
    state.draining = false;
    notifyQueue(profileId, state);
  }
}

/**
 * Enqueue one or more confirmed `Used for` writes for `profileId`.
 * Writes execute strictly in order for that account; a waiting write for the same kind is superseded
 * by the newer click. Switch-offs are never dropped based on the page's row.
 */
export function enqueueUsedForWrites(profileId: string, writes: readonly QueuedUsedForWrite[]): void {
  if (!profileId || writes.length === 0) return;
  const state = getOrCreateQueue(profileId);
  for (const write of writes) {
    if (write.baseAnswer && !state.latestPropAnswer) {
      state.latestPropAnswer = write.baseAnswer;
    }
    const flying = state.inFlight?.kind === write.kind ? state.inFlight : undefined;
    const waiting = state.pending.filter((item) => item.kind === write.kind);
    // A newer click for a kind replaces the waiting one; what is left to decide is whether anything still needs sending.
    const sameAsInFlight =
      flying?.place === write.place && (!write.saysWhichModels || flying.shown === write.shown);
    // Keep every switch-off; only drop a waiting switch-off cancelled by switching back on to an already-on row.
    const alreadyOn = waiting.length > 0 && !flying && write.place === "routable" && write.serverRoutable === true;
    const waitingOff =
      write.saysWhichModels && !sameAsInFlight && !alreadyOn
        ? waiting.find((item) => item.place === "not_routable")
        : undefined;
    state.pending = state.pending.filter((item) => item.kind !== write.kind || item === waitingOff);
    if (!sameAsInFlight && !alreadyOn) {
      state.pending.push(write);
    }
  }
  notifyQueue(profileId, state);
  void drainQueue(profileId, state);
}

function getQueueSnapshot(profileId: string): AccountUsedForQueueSnapshot {
  return queuesByProfile.get(profileId)?.snapshot ?? EMPTY_SNAPSHOT;
}

/**
 * Subscribe to optimistic/in-flight `Used for` save state for one account (`profileId`).
 *
 * Uses `useState` + `useEffect` rather than `useSyncExternalStore` so clearing `inFlight`
 * after `onSwitch` resolves schedules on React's default lane and batches into the same
 * commit as `ProvidersSection`'s `setUsedFor` read-back instead of flushing synchronously
 * ahead of the updated rows.
 */
export function useUsedForSaveQueue(profileId: string): AccountUsedForQueueSnapshot {
  const [bound, setBound] = useState<{
    profileId: string;
    snapshot: AccountUsedForQueueSnapshot;
  }>(() => ({ profileId, snapshot: getQueueSnapshot(profileId) }));

  useEffect(() => {
    if (!profileId) return;
    const state = getOrCreateQueue(profileId);
    const sync = () => setBound({ profileId, snapshot: state.snapshot });
    state.listeners.add(sync);
    sync();
    return () => {
      state.listeners.delete(sync);
      if (canDeleteQueue(state)) {
        queuesByProfile.delete(profileId);
      }
    };
  }, [profileId]);

  return bound.profileId === profileId ? bound.snapshot : getQueueSnapshot(profileId);
}
