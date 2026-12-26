import { useCallback, useEffect, useRef, useState } from "react";
import {
  PoolConflictError,
  updateAccountPool,
  type AccountPool,
  type PoolHarnessSignInRefView,
  type UpdateAccountPoolInput,
} from "@/gateway/accountPools";
import type { GatewayClient } from "@/gateway/client";
import {
  applyAttemptToPool,
  buildAllowedHarnessesAttempt,
  conflictAttempts,
  describeUnsavedAttempts,
  isAllowedHarnessesAttempt,
  planRedoOnFreshPool,
  type PoolAttemptedEdit,
  type PoolConflictFormatContext,
  type PoolConflictState,
} from "./poolConflict";

interface PoolQueuedItem {
  attempt: PoolAttemptedEdit;
  fromRedo: boolean;
}

interface PoolQueueBatch {
  attempts: PoolAttemptedEdit[];
  fromRedo: boolean;
}

interface PoolSaveQueueEntry {
  poolId: string;
  latestSavedPool: AccountPool;
  inFlight: PoolQueueBatch | null;
  queued: PoolQueuedItem[];
  savedCount: number;
  lastSuccessMessage: string | null;
  drainPromise: Promise<{ ok: boolean }>;
  resolveDrain: (result: { ok: boolean }) => void;
}

function entryHasRedoItems(entry: PoolSaveQueueEntry): boolean {
  return Boolean(entry.inFlight?.fromRedo || entry.queued.some((item) => item.fromRedo));
}

function isSimpleAdvancedField(
  attempt: PoolAttemptedEdit,
  field: "name" | "strategy" | "placement",
): boolean {
  if (attempt.kind !== "advanced" || attempt.toggledKind) return false;
  const keys = Object.keys(attempt.patch).filter(
    (k) => (attempt.patch as Record<string, unknown>)[k] !== undefined,
  );
  return keys.length === 1 && keys[0] === field;
}

/**
 * Append a new non-Redo edit onto the waiting queue, cancelling out pairs that
 * undo each other (except Allowed harnesses toggles, which keep order and merge
 * before sending so the at-least-one rule never drops a wanted change) and
 * coalescing repeated writes to the same single-value field. Never mutates
 * queued Redo items sitting ahead of new clicks.
 */
function compactQueuedAttempt(queued: PoolQueuedItem[], attempt: PoolAttemptedEdit): void {
  if (attempt.kind === "advanced" && attempt.toggledKind) {
    const { kind, enabled } = attempt.toggledKind;
    for (let i = queued.length - 1; i >= 0; i -= 1) {
      if (queued[i].fromRedo) break;
      const prev = queued[i].attempt;
      if (prev.kind === "advanced" && prev.toggledKind?.kind === kind) {
        queued.splice(i, 1);
        if (prev.toggledKind.enabled !== enabled) {
          // Exact opposite toggle cancels out cleanly.
          return;
        }
        break;
      }
    }
    queued.push({ attempt, fromRedo: false });
    return;
  }

  for (const field of ["name", "strategy", "placement"] as const) {
    if (isSimpleAdvancedField(attempt, field)) {
      for (let i = queued.length - 1; i >= 0; i -= 1) {
        if (queued[i].fromRedo) break;
        if (isSimpleAdvancedField(queued[i].attempt, field)) {
          queued.splice(i, 1);
        }
      }
      queued.push({ attempt, fromRedo: false });
      return;
    }
  }

  if (attempt.kind === "allowed-harnesses-reset") {
    for (let i = queued.length - 1; i >= 0; i -= 1) {
      if (queued[i].fromRedo) break;
      if (isAllowedHarnessesAttempt(queued[i].attempt)) {
        queued.splice(i, 1);
      }
    }
    queued.push({ attempt, fromRedo: false });
    return;
  }

  if (attempt.kind === "allowed-harnesses-toggle") {
    // Keep every Allowed harnesses toggle in order; consecutive toggles merge
    // before sending, so cancelling pairs here would risk dropping a wanted
    // change via the at-least-one rule.
    queued.push({ attempt, fromRedo: false });
    return;
  }

  if (attempt.kind === "add-sign-in") {
    for (let i = queued.length - 1; i >= 0; i -= 1) {
      if (queued[i].fromRedo) break;
      const prev = queued[i].attempt;
      if (prev.kind === "add-sign-in" && prev.profileId === attempt.profileId) {
        return;
      }
      if (prev.kind === "remove-sign-in" && prev.profileId === attempt.profileId) {
        queued.splice(i, 1);
        return;
      }
    }
    queued.push({ attempt, fromRedo: false });
    return;
  }

  if (attempt.kind === "remove-sign-in") {
    for (let i = queued.length - 1; i >= 0; i -= 1) {
      if (queued[i].fromRedo) break;
      const prev = queued[i].attempt;
      if (prev.kind === "remove-sign-in" && prev.profileId === attempt.profileId) {
        return;
      }
      if (prev.kind === "add-sign-in" && prev.profileId === attempt.profileId) {
        queued.splice(i, 1);
        return;
      }
    }
    queued.push({ attempt, fromRedo: false });
    return;
  }

  if (attempt.kind === "add-account") {
    for (let i = queued.length - 1; i >= 0; i -= 1) {
      if (queued[i].fromRedo) break;
      const prev = queued[i].attempt;
      if (prev.kind === "add-account" && prev.accountId === attempt.accountId) {
        return;
      }
    }
    queued.push({ attempt, fromRedo: false });
    return;
  }

  queued.push({ attempt, fromRedo: false });
}

function projectEntry(
  entry: PoolSaveQueueEntry,
  signInFor: (profileId: string) => PoolHarnessSignInRefView | undefined,
): AccountPool {
  let projected = entry.latestSavedPool;
  const lookup = { signInFor };
  if (entry.inFlight) {
    for (const attempt of entry.inFlight.attempts) {
      projected = applyAttemptToPool(projected, attempt, lookup);
    }
  }
  for (const item of entry.queued) {
    projected = applyAttemptToPool(projected, item.attempt, lookup);
  }
  return projected;
}

function formatFailureMessage(
  poolName: string,
  unsavedAttempts: readonly PoolAttemptedEdit[],
  err: unknown,
  formatContext: Pick<PoolConflictFormatContext, "profiles">,
  mounted: boolean,
): string {
  const allAllowedHarnesses =
    unsavedAttempts.length > 0 && unsavedAttempts.every((attempt) => isAllowedHarnessesAttempt(attempt));
  const summary = describeUnsavedAttempts(unsavedAttempts, poolName, formatContext);

  if (!mounted) {
    const subject = allAllowedHarnesses ? "allowed harnesses changes" : "changes";
    if (err instanceof PoolConflictError) {
      const name = err.pool?.name ?? poolName;
      const conflictSummary = describeUnsavedAttempts(unsavedAttempts, name, formatContext);
      return conflictSummary
        ? `Not all ${subject} for ${name} were saved because someone else changed it (${conflictSummary}). Reopen the pool to review.`
        : `Not all ${subject} for ${name} were saved because someone else changed it. Reopen the pool to review.`;
    }
    const detail = err instanceof Error && err.message.trim() ? err.message.trim() : "";
    if (detail) {
      return summary
        ? `Not all ${subject} for ${poolName} were saved (${summary}): ${detail}`
        : `Not all ${subject} for ${poolName} were saved: ${detail}`;
    }
    return summary
      ? `Not all ${subject} for ${poolName} were saved (${summary}).`
      : `Not all ${subject} for ${poolName} were saved.`;
  }

  const detail = err instanceof Error && err.message.trim() ? err.message.trim() : "";
  if (summary && detail) {
    return `Couldn't save ${poolName} (${summary}): ${detail}`;
  }
  if (summary) {
    return `Couldn't save ${poolName} (${summary}).`;
  }
  return detail || `Could not save ${poolName}.`;
}

export interface UsePoolSaveQueueOptions {
  gw: Pick<GatewayClient, "request">;
  formatContext: Pick<PoolConflictFormatContext, "profiles">;
  signInFor: (profileId: string) => PoolHarnessSignInRefView | undefined;
  adoptPoolRow: (row: AccountPool) => void;
  onAccountAdded: (accountId: string) => void;
  clearPoolConflict: (poolId: string) => void;
  updatePoolConflictAfterPartialRedo: (
    currentPool: AccountPool,
    remainingAttempts: PoolAttemptedEdit[],
  ) => void;
  handlePoolConflictError: (
    err: PoolConflictError,
    beforePool: AccountPool,
    attempts: PoolAttemptedEdit[],
    opts?: { replaceExisting?: boolean },
  ) => void;
  onSuccess: (message: string) => void;
  onInfo: (message: string) => void;
  onError: (message: string) => void;
}

export interface UsePoolSaveQueueResult {
  pendingPoolsById: Readonly<Record<string, AccountPool>>;
  pendingAddedAccountIds: ReadonlySet<string>;
  busyByPool: Readonly<Record<string, boolean>>;
  redoingByPool: Readonly<Record<string, boolean>>;
  hasPendingSave: boolean;
  getEffectivePool: (poolId: string) => AccountPool | undefined;
  enqueueEdit: (savedPool: AccountPool, attempt: PoolAttemptedEdit) => void;
  enqueueAllowedHarnesses: (savedPool: AccountPool, next: string[] | null) => void;
  redoConflict: (conflict: PoolConflictState, currentSavedPool?: AccountPool) => void;
  waitForPoolQueue: (poolId: string) => Promise<{ ok: boolean }>;
}

/**
 * Shared per-pool FIFO save queue for every control that saves a pool via
 * `pools.update`. Holds single `PoolAttemptedEdit` changes, applies each to
 * the latest saved pool using its returned revision, projects pending choices
 * immediately so controls stay clickable, keeps draining after unmount, and
 * surfaces every unsaved change on conflict or error.
 */
export function usePoolSaveQueue(options: UsePoolSaveQueueOptions): UsePoolSaveQueueResult {
  const [pendingPoolsById, setPendingPoolsById] = useState<Record<string, AccountPool>>({});
  const [pendingAddedAccountIds, setPendingAddedAccountIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [busyByPool, setBusyByPool] = useState<Record<string, boolean>>({});
  const [redoingByPool, setRedoingByPool] = useState<Record<string, boolean>>({});
  const queuesRef = useRef<Map<string, PoolSaveQueueEntry>>(new Map());
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncUiState = useCallback(() => {
    if (!mountedRef.current) return;
    const nextPools: Record<string, AccountPool> = {};
    const nextBusy: Record<string, boolean> = {};
    const nextRedoing: Record<string, boolean> = {};
    const nextAdded = new Set<string>();

    for (const [poolId, entry] of queuesRef.current.entries()) {
      nextPools[poolId] = projectEntry(entry, optionsRef.current.signInFor);
      nextBusy[poolId] = true;
      if (entryHasRedoItems(entry)) nextRedoing[poolId] = true;
      if (entry.inFlight) {
        for (const attempt of entry.inFlight.attempts) {
          if (attempt.kind === "add-account") nextAdded.add(attempt.accountId);
        }
      }
      for (const item of entry.queued) {
        if (item.attempt.kind === "add-account") nextAdded.add(item.attempt.accountId);
      }
    }

    setPendingPoolsById(nextPools);
    setBusyByPool(nextBusy);
    setRedoingByPool(nextRedoing);
    setPendingAddedAccountIds(nextAdded);
  }, []);

  const startDrain = useCallback(
    (entry: PoolSaveQueueEntry) => {
      // Closing or reloading the tab drops what still waits behind the save in flight, so the browser asks first. Tied to
      // the queue and not to the page, since a queue goes on draining after its page is left.
      const warnBeforeUnload = (event: BeforeUnloadEvent) => {
        if (entry.queued.length === 0) return;
        event.preventDefault();
        event.returnValue = "";
      };
      window.addEventListener("beforeunload", warnBeforeUnload);

      const finishEntry = (ok: boolean) => {
        window.removeEventListener("beforeunload", warnBeforeUnload);
        if (queuesRef.current.get(entry.poolId) === entry) {
          queuesRef.current.delete(entry.poolId);
        }
        entry.inFlight = null;
        entry.queued = [];
        syncUiState();
        entry.resolveDrain({ ok });
      };

      const maybeClearCompletedRedoBanner = (justHandledRedo: boolean, poolId: string) => {
        if (!justHandledRedo) return;
        if (entry.queued.some((item) => item.fromRedo)) return;
        if (mountedRef.current) {
          optionsRef.current.clearPoolConflict(poolId);
        }
      };

      const run = async () => {
        try {
          while (entry.queued.length > 0) {
            const beforePool = entry.latestSavedPool;

            if (beforePool.revision === null) {
              const remainingRedoAttempts = entry.queued
                .filter((item) => item.fromRedo)
                .map((item) => item.attempt);
              const unsaved = entry.queued.map((item) => item.attempt);
              finishEntry(false);
              if (mountedRef.current && remainingRedoAttempts.length > 0) {
                optionsRef.current.updatePoolConflictAfterPartialRedo(
                  beforePool,
                  remainingRedoAttempts,
                );
              }
              optionsRef.current.onError(
                formatFailureMessage(
                  beforePool.name,
                  unsaved,
                  new Error(`${beforePool.name} needs repair before saving.`),
                  optionsRef.current.formatContext,
                  mountedRef.current,
                ),
              );
              return;
            }

            // Batch consecutive queued non-Redo allowed-harnesses edits during normal saves so
            // rapid allowed-harnesses clicks send one follow-up save while preserving
            // every individual attempt for conflict and error messages.
            let batchAttempts: PoolAttemptedEdit[] = [];
            let batchFromRedo = false;
            let batchInput: UpdateAccountPoolInput | null = null;
            let batchSuccessMessage = `Saved ${beforePool.name}.`;
            let batchAddedAccountId: string | undefined;

            const firstItem = entry.queued[0];
            if (!firstItem.fromRedo && isAllowedHarnessesAttempt(firstItem.attempt)) {
              let runEnd = 1;
              while (
                runEnd < entry.queued.length &&
                !entry.queued[runEnd].fromRedo &&
                isAllowedHarnessesAttempt(entry.queued[runEnd].attempt)
              ) {
                runEnd += 1;
              }
              const runSlice = entry.queued.splice(0, runEnd).map((item) => item.attempt);
              if (runSlice.length === 1) {
                const plan = planRedoOnFreshPool(beforePool, runSlice[0]);
                if (plan.canRedo === false) {
                  if (!plan.alreadySatisfied) {
                    optionsRef.current.onInfo(plan.reason);
                  }
                  syncUiState();
                  continue;
                }
                batchAttempts = [runSlice[0]];
                batchFromRedo = false;
                batchInput = plan.input;
                batchSuccessMessage = plan.successMessage;
              } else {
                let simPool = beforePool;
                const applied: PoolAttemptedEdit[] = [];
                for (const item of runSlice) {
                  const plan = planRedoOnFreshPool(simPool, item);
                  if (plan.canRedo) {
                    applied.push(item);
                    simPool = applyAttemptToPool(simPool, item, {
                      signInFor: optionsRef.current.signInFor,
                    });
                  } else if (plan.canRedo === false && !plan.alreadySatisfied) {
                    optionsRef.current.onInfo(plan.reason);
                  }
                }
                if (applied.length === 0) {
                  syncUiState();
                  continue;
                }
                const targetPolicy = simPool.allowedHarnessesPolicy;
                const nextAllowed: string[] | null =
                  !targetPolicy || targetPolicy.mode === "all-compatible"
                    ? null
                    : targetPolicy.mode === "restricted"
                      ? [...targetPolicy.harnesses]
                      : null;
                // Check if the combined batch returned to beforePool's saved policy.
                const combinedCheck =
                  nextAllowed === null
                    ? planRedoOnFreshPool(beforePool, { kind: "allowed-harnesses-reset" })
                    : planRedoOnFreshPool(beforePool, {
                        kind: "allowed-harnesses-set",
                        harnesses: nextAllowed,
                      });
                if (combinedCheck.canRedo === false) {
                  syncUiState();
                  continue;
                }
                batchAttempts = applied;
                batchFromRedo = false;
                batchInput = combinedCheck.input;
                batchSuccessMessage = combinedCheck.successMessage;
              }
            } else {
              const nextItem = entry.queued.shift()!;
              const plan = planRedoOnFreshPool(beforePool, nextItem.attempt);
              if (plan.canRedo === false) {
                if (nextItem.fromRedo || !plan.alreadySatisfied) {
                  optionsRef.current.onInfo(plan.reason);
                }
                maybeClearCompletedRedoBanner(nextItem.fromRedo, beforePool.id);
                syncUiState();
                continue;
              }
              batchAttempts = [nextItem.attempt];
              batchFromRedo = nextItem.fromRedo;
              batchInput = plan.input;
              batchSuccessMessage = plan.successMessage;
              batchAddedAccountId = plan.addedAccountId;
            }

            if (!batchInput) continue;

            entry.inFlight = { attempts: batchAttempts, fromRedo: batchFromRedo };
            syncUiState();

            const updated = await updateAccountPool(optionsRef.current.gw, batchInput);
            entry.latestSavedPool = updated;
            entry.inFlight = null;
            entry.savedCount += 1;
            entry.lastSuccessMessage = batchSuccessMessage;

            if (mountedRef.current) {
              optionsRef.current.adoptPoolRow(updated);
              if (batchAddedAccountId) {
                optionsRef.current.onAccountAdded(batchAddedAccountId);
              }
            }
            maybeClearCompletedRedoBanner(batchFromRedo, updated.id);
            syncUiState();
          }

          const savedCount = entry.savedCount;
          const lastMessage = entry.lastSuccessMessage;
          finishEntry(true);

          if (savedCount > 0 && lastMessage) {
            optionsRef.current.onSuccess(lastMessage);
          }
        } catch (err) {
          const failedBeforePool = entry.latestSavedPool;
          const remainingRedoAttempts: PoolAttemptedEdit[] = [
            ...(entry.inFlight?.fromRedo ? entry.inFlight.attempts : []),
            ...entry.queued.filter((item) => item.fromRedo).map((item) => item.attempt),
          ];
          const unsavedAttempts: PoolAttemptedEdit[] = [
            ...(entry.inFlight?.attempts ?? []),
            ...entry.queued.map((item) => item.attempt),
          ];
          const wasRedoing = Boolean(entry.inFlight?.fromRedo || remainingRedoAttempts.length > 0);
          finishEntry(false);

          if (!mountedRef.current) {
            optionsRef.current.onError(
              formatFailureMessage(
                failedBeforePool.name,
                unsavedAttempts,
                err,
                optionsRef.current.formatContext,
                false,
              ),
            );
            return;
          }

          if (err instanceof PoolConflictError) {
            optionsRef.current.handlePoolConflictError(err, failedBeforePool, unsavedAttempts, {
              replaceExisting: wasRedoing,
            });
            return;
          }

          if (remainingRedoAttempts.length > 0) {
            optionsRef.current.updatePoolConflictAfterPartialRedo(
              failedBeforePool,
              remainingRedoAttempts,
            );
          }

          optionsRef.current.onError(
            formatFailureMessage(
              failedBeforePool.name,
              unsavedAttempts,
              err,
              optionsRef.current.formatContext,
              true,
            ),
          );
        }
      };

      void run();
    },
    [syncUiState],
  );

  const getEffectivePool = useCallback((poolId: string): AccountPool | undefined => {
    const entry = queuesRef.current.get(poolId);
    if (!entry) return undefined;
    return projectEntry(entry, optionsRef.current.signInFor);
  }, []);

  const enqueueEdit = useCallback(
    (savedPool: AccountPool, attempt: PoolAttemptedEdit) => {
      const existing = queuesRef.current.get(savedPool.id);
      if (existing) {
        // When a user clicks a new control while a save or Redo is running, keep it queued behind it.
        compactQueuedAttempt(existing.queued, attempt);
        syncUiState();
        return;
      }

      if (savedPool.revision === null) {
        optionsRef.current.onError(`${savedPool.name} needs repair before saving.`);
        return;
      }

      // Skip starting a save when the pool is already in the requested state.
      const check = planRedoOnFreshPool(savedPool, attempt);
      if (check.canRedo === false) {
        if (!check.alreadySatisfied) {
          optionsRef.current.onInfo(check.reason);
        }
        return;
      }

      let resolveDrain!: (result: { ok: boolean }) => void;
      const drainPromise = new Promise<{ ok: boolean }>((resolve) => {
        resolveDrain = resolve;
      });
      const entry: PoolSaveQueueEntry = {
        poolId: savedPool.id,
        latestSavedPool: savedPool,
        inFlight: null,
        queued: [{ attempt, fromRedo: false }],
        savedCount: 0,
        lastSuccessMessage: null,
        drainPromise,
        resolveDrain,
      };
      queuesRef.current.set(savedPool.id, entry);
      syncUiState();
      startDrain(entry);
    },
    [startDrain, syncUiState],
  );

  const enqueueAllowedHarnesses = useCallback(
    (savedPool: AccountPool, next: string[] | null) => {
      if (next !== null && next.length === 0) return;
      const effectivePool = getEffectivePool(savedPool.id) ?? savedPool;
      const attempt = buildAllowedHarnessesAttempt(effectivePool, next);
      enqueueEdit(savedPool, attempt);
    },
    [enqueueEdit, getEffectivePool],
  );

  const redoConflict = useCallback(
    (conflict: PoolConflictState, currentSavedPool?: AccountPool) => {
      const attempts = conflictAttempts(conflict);
      if (attempts.length === 0) return;
      const existing = queuesRef.current.get(conflict.poolId);
      if (existing) return;

      const startPool =
        currentSavedPool && currentSavedPool.id === conflict.poolId
          ? currentSavedPool
          : conflict.freshPool;

      if (startPool.revision === null) {
        optionsRef.current.onError(`${startPool.name} needs repair before saving.`);
        return;
      }

      let resolveDrain!: (result: { ok: boolean }) => void;
      const drainPromise = new Promise<{ ok: boolean }>((resolve) => {
        resolveDrain = resolve;
      });
      const entry: PoolSaveQueueEntry = {
        poolId: conflict.poolId,
        latestSavedPool: startPool,
        inFlight: null,
        queued: attempts.map((attempt) => ({ attempt, fromRedo: true })),
        savedCount: 0,
        lastSuccessMessage: null,
        drainPromise,
        resolveDrain,
      };
      queuesRef.current.set(conflict.poolId, entry);
      syncUiState();
      startDrain(entry);
    },
    [startDrain, syncUiState],
  );

  const waitForPoolQueue = useCallback(async (poolId: string): Promise<{ ok: boolean }> => {
    const entry = queuesRef.current.get(poolId);
    if (!entry) return { ok: true };
    return entry.drainPromise;
  }, []);

  return {
    pendingPoolsById,
    pendingAddedAccountIds,
    busyByPool,
    redoingByPool,
    hasPendingSave: Object.keys(pendingPoolsById).length > 0,
    getEffectivePool,
    enqueueEdit,
    enqueueAllowedHarnesses,
    redoConflict,
    waitForPoolQueue,
  };
}
