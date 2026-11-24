import { queueEnqueued, queueFinished, queueStarted } from "../infra/queue-metrics.js";
import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** Queue-metrics series (infra/queue-metrics.ts). */
export const TURN_SLOT_INTERACTIVE_SERIES = "turn-slot:interactive";
export const TURN_SLOT_BACKGROUND_SERIES = "turn-slot:background";

/**
 * Global turn budget (#223): one place that bounds how many turn loops
 * execute at once, whatever kind of agent holds them — chat, subagent,
 * worker, teammate, cron, engram. Every embedded run acquires a slot inside
 * its global-lane task body (runEmbeddedPiAgent), so the count is of
 * actually-executing turns, never of blocked session-lane wrappers.
 *
 * Two classes with interactive priority:
 *  - "interactive" (main-lane chat turns) may use every slot and always
 *    dispatches ahead of background work.
 *  - "background" (subagent/worker/cron/engram) keeps
 *    `reservedInteractive` slots free for chat, and can be held entirely by
 *    named holds (disk critical, operator pause) — interactive still runs.
 *
 * FAIL OPEN: a null budget disables slot counting completely (the static
 * lane widths remain the only bound), and background holds apply even with
 * a null budget so "pause background work" works on every box. Waiters are
 * FIFO within their class; releasing a slot, widening the budget or clearing
 * a hold wakes the queue.
 */

export type TurnClass = "interactive" | "background";

export interface TurnSlotRequest {
  class: TurnClass;
  /** Session key for queue surfacing; redaction is the reader's job. */
  sessionKey?: string;
  /** Global lane the turn executes in (main/subagent/engram/cron). */
  lane?: string;
  runId?: string;
  /**
   * Priority path for background turns: dispatches ahead of all queued
   * background work and ignores background holds (disk pause, operator
   * pause). Deliberately NOT a cap bypass — it still fits within the total
   * budget and never consumes the interactive reservation, so marking work
   * urgent reorders it, it cannot overload the box. No effect on
   * interactive requests (they already lead the queue).
   */
  priority?: boolean;
}

export interface TurnHold {
  key: string;
  reason: string;
  sinceMs: number;
}

export interface TurnWaiterInfo {
  class: TurnClass;
  sessionKey?: string;
  lane?: string;
  runId?: string;
  enqueuedAtMs: number;
  /** 1-based dispatch position across the wait queues. */
  position: number;
  /** Present when the waiter took the background priority path. */
  priority?: boolean;
}

export interface TurnBudgetSnapshot {
  /** Null: no budget — static lane widths are the only bound. */
  budget: number | null;
  /** Slots kept free for interactive turns while background work queues. */
  reservedInteractive: number;
  executing: { total: number; interactive: number; background: number };
  waiting: TurnWaiterInfo[];
  holds: TurnHold[];
  /** True while any hold pauses background dispatch. */
  backgroundHeld: boolean;
}

type Waiter = {
  request: TurnSlotRequest;
  enqueuedAtMs: number;
  grant: () => void;
};

const TURN_BUDGET_STATE_KEY = Symbol.for("player-one.turnBudgetState");

const state = resolveGlobalSingleton(TURN_BUDGET_STATE_KEY, () => ({
  budget: null as number | null,
  reservedInteractive: 0,
  executingInteractive: 0,
  executingBackground: 0,
  interactiveWaiters: [] as Waiter[],
  priorityBackgroundWaiters: [] as Waiter[],
  backgroundWaiters: [] as Waiter[],
  holds: new Map<string, TurnHold>(),
  changeSubscribers: new Set<() => void>(),
}));

function executingTotal(): number {
  return state.executingInteractive + state.executingBackground;
}

function backgroundCap(): number | null {
  if (state.budget === null) {
    return null;
  }
  return Math.max(1, state.budget - state.reservedInteractive);
}

function canDispatchInteractive(): boolean {
  return state.budget === null || executingTotal() < state.budget;
}

function canDispatchBackground(priority = false): boolean {
  // Priority background ignores holds — it can still run while the queue is
  // paused — but never the caps: order is negotiable, volume is not.
  if (!priority && state.holds.size > 0) {
    return false;
  }
  if (state.budget === null) {
    return true;
  }
  const cap = backgroundCap();
  return executingTotal() < state.budget && (cap === null || state.executingBackground < cap);
}

function notifyChanged(): void {
  for (const cb of state.changeSubscribers) {
    try {
      cb();
    } catch (err) {
      diag.warn(`turn budget change subscriber failed: ${String(err)}`);
    }
  }
}

/** Dispatch as many waiters as the budget and holds currently allow. */
function pump(): void {
  let dispatched = false;
  while (state.interactiveWaiters.length > 0 && canDispatchInteractive()) {
    const waiter = state.interactiveWaiters.shift() as Waiter;
    state.executingInteractive += 1;
    dispatched = true;
    waiter.grant();
  }
  while (state.priorityBackgroundWaiters.length > 0 && canDispatchBackground(true)) {
    const waiter = state.priorityBackgroundWaiters.shift() as Waiter;
    state.executingBackground += 1;
    dispatched = true;
    waiter.grant();
  }
  while (state.backgroundWaiters.length > 0 && canDispatchBackground()) {
    const waiter = state.backgroundWaiters.shift() as Waiter;
    state.executingBackground += 1;
    dispatched = true;
    waiter.grant();
  }
  if (dispatched) {
    notifyChanged();
  }
}

/**
 * Set (or clear, with null) the global budget. `reservedInteractive` slots
 * within the budget are kept free for interactive turns. Widening or
 * clearing wakes waiting turns; narrowing never evicts executing ones — the
 * count converges as they finish.
 */
export function configureTurnBudget(opts: { budget: number | null; reservedInteractive?: number }): void {
  const budget =
    typeof opts.budget === "number" && Number.isFinite(opts.budget) && opts.budget > 0 ? Math.floor(opts.budget) : null;
  const reserved = Math.max(0, Math.floor(opts.reservedInteractive ?? 0));
  // Reservation must leave at least one background slot or background work
  // could never run at all under a tiny budget.
  state.budget = budget;
  state.reservedInteractive = budget === null ? reserved : Math.min(reserved, budget - 1);
  pump();
  notifyChanged();
}

/**
 * Pause (reason: string) or resume (null) background turn dispatch under a
 * named hold. Holds stack by key — disk pressure and an operator pause can
 * coexist and each clears independently. Interactive turns are never held.
 */
export function setTurnBackgroundHold(key: string, reason: string | null): void {
  const cleaned = key.trim();
  if (!cleaned) {
    return;
  }
  if (reason === null) {
    if (state.holds.delete(cleaned)) {
      diag.info(`turn budget hold cleared: ${cleaned}`);
      pump();
      notifyChanged();
    }
    return;
  }
  const existing = state.holds.get(cleaned);
  if (existing && existing.reason === reason) {
    return;
  }
  state.holds.set(cleaned, {
    key: cleaned,
    reason,
    sinceMs: existing?.sinceMs ?? Date.now(),
  });
  diag.info(`turn budget hold set: ${cleaned} (${reason})`);
  notifyChanged();
}

/**
 * Acquire one executing-turn slot; resolves when the turn may run. The
 * returned release function is idempotent. Callers MUST release in a
 * finally block around the whole turn body.
 */
export function acquireTurnSlot(request: TurnSlotRequest): Promise<() => void> {
  const makeRelease = (cls: TurnClass): (() => void) => {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (cls === "interactive") {
        state.executingInteractive = Math.max(0, state.executingInteractive - 1);
      } else {
        state.executingBackground = Math.max(0, state.executingBackground - 1);
      }
      pump();
      notifyChanged();
    };
  };

  if (request.class === "interactive" ? canDispatchInteractive() : canDispatchBackground(request.priority === true)) {
    if (request.class === "interactive") {
      state.executingInteractive += 1;
    } else {
      state.executingBackground += 1;
    }
    notifyChanged();
    return Promise.resolve(makeRelease(request.class));
  }

  return new Promise<() => void>((resolve) => {
    const waiter: Waiter = {
      request,
      enqueuedAtMs: Date.now(),
      grant: () => resolve(makeRelease(request.class)),
    };
    if (request.class === "interactive") {
      state.interactiveWaiters.push(waiter);
    } else if (request.priority === true) {
      state.priorityBackgroundWaiters.push(waiter);
    } else {
      state.backgroundWaiters.push(waiter);
    }
    diag.info(
      `turn queued: class=${request.class} lane=${request.lane ?? "?"} ` +
        `executing=${executingTotal()}/${state.budget ?? "∞"} ` +
        `waiting=${state.interactiveWaiters.length + state.backgroundWaiters.length}` +
        (state.holds.size > 0 ? ` held=[${[...state.holds.keys()].join(",")}]` : ""),
    );
    notifyChanged();
  });
}

/**
 * Wrap a turn task so it holds a slot for exactly its own execution. A null
 * request (exempt lane) returns the task untouched. The slot is acquired
 * INSIDE the caller's lane task, so a waiting turn occupies its global-lane
 * slot while queued — that is deliberate: lanes bound shape, the budget
 * bounds actual execution, and no cross-lane pump condition exists to
 * deadlock (#223 design note).
 */
export function withTurnSlot<T>(request: TurnSlotRequest | null, task: () => Promise<T>): () => Promise<T> {
  if (!request) {
    return task;
  }
  return async () => {
    // Counters only (infra/queue-metrics.ts): the wait for a slot, and the turn's time holding it.
    const series = request.class === "interactive" ? TURN_SLOT_INTERACTIVE_SERIES : TURN_SLOT_BACKGROUND_SERIES;
    const enqueuedAt = Date.now();
    queueEnqueued(series);
    const release = await acquireTurnSlot(request);
    const startedAt = Date.now();
    queueStarted(series, startedAt - enqueuedAt);
    try {
      return await task();
    } finally {
      queueFinished(series, Date.now() - startedAt);
      release();
    }
  };
}

/** Live view for status tools, the sessions.active RPC and the UI. */
export function getTurnBudgetSnapshot(): TurnBudgetSnapshot {
  const waiting: TurnWaiterInfo[] = [];
  let position = 1;
  // Interactive waiters dispatch first, so they hold the leading positions.
  for (const waiter of state.interactiveWaiters) {
    waiting.push({
      class: waiter.request.class,
      sessionKey: waiter.request.sessionKey,
      lane: waiter.request.lane,
      runId: waiter.request.runId,
      enqueuedAtMs: waiter.enqueuedAtMs,
      position: position++,
    });
  }
  for (const waiter of [...state.priorityBackgroundWaiters, ...state.backgroundWaiters]) {
    waiting.push({
      class: waiter.request.class,
      sessionKey: waiter.request.sessionKey,
      lane: waiter.request.lane,
      runId: waiter.request.runId,
      enqueuedAtMs: waiter.enqueuedAtMs,
      position: position++,
      ...(waiter.request.priority === true ? { priority: true } : {}),
    });
  }
  return {
    budget: state.budget,
    reservedInteractive: state.reservedInteractive,
    executing: {
      total: executingTotal(),
      interactive: state.executingInteractive,
      background: state.executingBackground,
    },
    waiting,
    holds: [...state.holds.values()],
    backgroundHeld: state.holds.size > 0,
  };
}

/** Subscribe to queue changes (dispatch, release, hold, resize). */
export function onTurnBudgetChange(cb: () => void): () => void {
  state.changeSubscribers.add(cb);
  return () => state.changeSubscribers.delete(cb);
}

/**
 * Recover after a SIGUSR1 in-process restart, alongside resetAllLanes():
 * interrupted turns from the previous lifecycle never ran their finally
 * blocks, so the executing counters hold phantom slots that would otherwise
 * throttle the budget forever. Waiters are dropped WITHOUT granting — they
 * belong to started task bodies whose lane generation was bumped, so
 * granting would start zombie work while dropping merely leaves an already
 * orphaned promise pending, exactly how the lanes treat interrupted actives.
 * Queued-but-unstarted lane entries were preserved by resetAllLanes and will
 * acquire fresh slots when they start. The budget, reservation and holds
 * survive: disk holds are re-evaluated by the next monitor tick, and an
 * operator pause is explicit intent, not runtime state.
 */
export function resetTurnBudgetRuntime(): void {
  state.executingInteractive = 0;
  state.executingBackground = 0;
  state.interactiveWaiters = [];
  state.priorityBackgroundWaiters = [];
  state.backgroundWaiters = [];
  notifyChanged();
}

/** Test-only: reset every counter, queue and hold. */
export function resetTurnBudgetForTests(): void {
  state.budget = null;
  state.reservedInteractive = 0;
  state.executingInteractive = 0;
  state.executingBackground = 0;
  // Grant leftover waiters so dangling test promises settle.
  for (const waiter of [...state.interactiveWaiters, ...state.priorityBackgroundWaiters, ...state.backgroundWaiters]) {
    waiter.grant();
  }
  state.interactiveWaiters = [];
  state.priorityBackgroundWaiters = [];
  state.backgroundWaiters = [];
  state.holds.clear();
  state.changeSubscribers.clear();
}
