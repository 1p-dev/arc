import type { TurnLimitMode } from "../config/turn-limit-mode.js";
import { queueDropped, queueEnqueued, queueFinished, queueStarted } from "../infra/queue-metrics.js";
import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { CommandLaneWithdrawnError } from "./command-queue.js";

/** Queue-metrics series (infra/queue-metrics.ts). */
export const TURN_SLOT_INTERACTIVE_SERIES = "turn-slot:interactive";
export const TURN_SLOT_BACKGROUND_SERIES = "turn-slot:background";
/** The operator's own messages under the one limit, as the runner marks them (#224b). */
export const TURN_SLOT_OPERATOR_SERIES = "turn-slot:operator";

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
 * The one turn limit (24 Nov 2026, `turnLimitMode` "global", the default):
 * this budget is THE limit, the `main` and `subagent` lanes are opened up so
 * every turn waits here. A request marked `operator` goes ahead of every
 * waiting agent or system turn, behind only earlier operator requests; the
 * runner marks the operator's own messages (#224b, `isOperatorRun`).
 * It still takes a free slot: it reorders, it never overloads.
 *
 * FAIL OPEN (only under "lanes": the one limit always has a budget): a null
 * budget disables slot counting completely (the static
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
  /** Session key of the sender that queued this turn, when known (e.g. teammate send). */
  senderSessionKey?: string;
  /** Global lane the turn executes in (main/subagent/engram/cron). */
  lane?: string;
  runId?: string;
  /** The turn's own stop: once it aborts, the turn does no work, though it waits for its place until it can end. */
  stopSignal?: AbortSignal;
  /**
   * Priority path for background turns: dispatches ahead of all queued
   * background work and ignores background holds (disk pause, operator
   * pause). Deliberately NOT a cap bypass — it still fits within the total
   * budget and never consumes the interactive reservation, so marking work
   * urgent reorders it, it cannot overload the box. No effect on
   * interactive requests (they already lead the queue).
   */
  priority?: boolean;
  /**
   * The operator's own message starts this turn (set by the runner, #224b:
   * agents/pi-embedded-runner/operator-run.ts).
   * Under the one limit it dispatches ahead of every other waiter, in its own
   * order among operator turns. Counted as interactive. Ignored under "lanes".
   */
  operator?: boolean;
}

export interface TurnHold {
  key: string;
  reason: string;
  sinceMs: number;
  /** Monotonic per-process episode counter incremented when this hold transitions absent -> present. */
  episodeId: number;
}

export interface TurnHeldEvent {
  hold: TurnHold;
  holds: TurnHold[];
  sessionKey?: string;
  senderSessionKey?: string;
  lane?: string;
  runId?: string;
  enqueuedAtMs: number;
}

export interface TurnHoldClearedEvent {
  hold: TurnHold;
  remainingHolds: TurnHold[];
}

export type TurnPauseReason = "disk" | "operator";

export interface SessionTurnHold {
  key: string;
  pauseReason: TurnPauseReason;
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
  /** Present for the operator's own message, which goes first. */
  operator?: boolean;
}

export interface TurnBudgetSnapshot {
  /**
   * "global": the budget is the one limit, operator messages first (#224b);
   * "lanes": the older budget.
   */
  mode: TurnLimitMode;
  /** Null (under "lanes" only): no budget — static lane widths are the only bound. */
  budget: number | null;
  /** Slots kept free for interactive turns while background work queues. */
  reservedInteractive: number;
  /**
   * Slots only the operator's own messages may take. 0: none is kept apart
   * (#224b, 24 Nov 2026); the reserved interactive slots serve the operator's
   * messages first.
   */
  reservedOperator: number;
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
  mode: "lanes" as TurnLimitMode,
  operatorFirst: false,
  reservedOperator: 0,
  executingOperator: 0,
  operatorWaiters: [] as Waiter[],
  budget: null as number | null,
  reservedInteractive: 0,
  executingInteractive: 0,
  executingBackground: 0,
  interactiveWaiters: [] as Waiter[],
  priorityBackgroundWaiters: [] as Waiter[],
  backgroundWaiters: [] as Waiter[],
  backgroundWaitersBySession: new Map<string, number>(),
  allWaitersBySession: new Map<string, number>(),
  holds: new Map<string, TurnHold>(),
  nextHoldEpisodeId: 0,
  changeSubscribers: new Set<() => void>(),
  heldSubscribers: new Set<(event: TurnHeldEvent) => void>(),
  holdClearedSubscribers: new Set<(event: TurnHoldClearedEvent) => void>(),
}));

function adjustSessionWaitCount(map: Map<string, number>, sessionKey: string | undefined, delta: number): void {
  const key = sessionKey?.trim();
  if (!key) {
    return;
  }
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) {
    map.delete(key);
  } else {
    map.set(key, next);
  }
}

function pauseReasonForHoldKey(key: string): TurnPauseReason {
  return key === "disk-critical" || key === "disk-safeguard" ? "disk" : "operator";
}

function executingTotal(): number {
  return state.executingInteractive + state.executingBackground;
}

function waitingTotal(): number {
  return (
    state.operatorWaiters.length +
    state.interactiveWaiters.length +
    state.priorityBackgroundWaiters.length +
    state.backgroundWaiters.length
  );
}

function backgroundCap(): number | null {
  if (state.budget === null) {
    return null;
  }
  return Math.max(1, state.budget - state.reservedOperator - state.reservedInteractive);
}

/**
 * Turns that are not the operator's may hold every slot but the operator's
 * reserved ones, so an operator message finds a slot free at once rather
 * than waiting out a whole agent turn. The operator may use every slot.
 */
function nonOperatorCap(): number | null {
  if (state.budget === null) {
    return null;
  }
  return Math.max(1, state.budget - state.reservedOperator);
}

function canDispatchOperator(): boolean {
  return state.budget === null || executingTotal() < state.budget;
}

function canDispatchInteractive(): boolean {
  if (state.budget === null) {
    return true;
  }
  const cap = nonOperatorCap() as number;
  return executingTotal() < state.budget && executingTotal() - state.executingOperator < cap;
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
  return (
    executingTotal() < state.budget &&
    executingTotal() - state.executingOperator < (nonOperatorCap() as number) &&
    (cap === null || state.executingBackground < cap)
  );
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

function primaryHold(holds: ReadonlyMap<string, TurnHold>): TurnHold | undefined {
  return holds.get("disk-safeguard") ?? holds.get("disk-critical") ?? holds.values().next().value;
}

function emitTurnHeld(hold: TurnHold, waiter: Waiter): void {
  if (state.heldSubscribers.size === 0) {
    return;
  }
  const event: TurnHeldEvent = {
    hold: { ...hold },
    holds: [...state.holds.values()].map((entry) => ({ ...entry })),
    ...(waiter.request.sessionKey ? { sessionKey: waiter.request.sessionKey } : {}),
    ...(waiter.request.senderSessionKey ? { senderSessionKey: waiter.request.senderSessionKey } : {}),
    ...(waiter.request.lane ? { lane: waiter.request.lane } : {}),
    ...(waiter.request.runId ? { runId: waiter.request.runId } : {}),
    enqueuedAtMs: waiter.enqueuedAtMs,
  };
  for (const cb of state.heldSubscribers) {
    try {
      cb(event);
    } catch (err) {
      diag.warn(`turn budget held subscriber failed: ${String(err)}`);
    }
  }
}

function emitTurnHoldCleared(hold: TurnHold): void {
  if (state.holdClearedSubscribers.size === 0) {
    return;
  }
  const event: TurnHoldClearedEvent = {
    hold: { ...hold },
    remainingHolds: [...state.holds.values()].map((entry) => ({ ...entry })),
  };
  for (const cb of state.holdClearedSubscribers) {
    try {
      cb(event);
    } catch (err) {
      diag.warn(`turn budget hold-cleared subscriber failed: ${String(err)}`);
    }
  }
}

/** Dispatch as many waiters as the budget and holds currently allow. */
function pump(): void {
  let dispatched = false;
  while (state.operatorWaiters.length > 0 && canDispatchOperator()) {
    const waiter = state.operatorWaiters.shift() as Waiter;
    adjustSessionWaitCount(state.allWaitersBySession, waiter.request.sessionKey, -1);
    state.executingInteractive += 1;
    state.executingOperator += 1;
    dispatched = true;
    waiter.grant();
  }
  while (state.interactiveWaiters.length > 0 && canDispatchInteractive()) {
    const waiter = state.interactiveWaiters.shift() as Waiter;
    adjustSessionWaitCount(state.allWaitersBySession, waiter.request.sessionKey, -1);
    state.executingInteractive += 1;
    dispatched = true;
    waiter.grant();
  }
  while (state.priorityBackgroundWaiters.length > 0 && canDispatchBackground(true)) {
    const waiter = state.priorityBackgroundWaiters.shift() as Waiter;
    adjustSessionWaitCount(state.allWaitersBySession, waiter.request.sessionKey, -1);
    state.executingBackground += 1;
    dispatched = true;
    waiter.grant();
  }
  while (state.backgroundWaiters.length > 0 && canDispatchBackground()) {
    const waiter = state.backgroundWaiters.shift() as Waiter;
    adjustSessionWaitCount(state.allWaitersBySession, waiter.request.sessionKey, -1);
    adjustSessionWaitCount(state.backgroundWaitersBySession, waiter.request.sessionKey, -1);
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
export function configureTurnBudget(opts: {
  budget: number | null;
  reservedInteractive?: number;
  /** Slots only operator messages may take (the one limit); 0 under "lanes". */
  reservedOperator?: number;
  mode?: TurnLimitMode;
  operatorFirst?: boolean;
}): void {
  const budget =
    typeof opts.budget === "number" && Number.isFinite(opts.budget) && opts.budget > 0 ? Math.floor(opts.budget) : null;
  const reserved = Math.max(0, Math.floor(opts.reservedInteractive ?? 0));
  // Reservation must leave at least one background slot or background work
  // could never run at all under a tiny budget.
  state.budget = budget;
  state.mode = opts.mode ?? "lanes";
  state.operatorFirst = opts.operatorFirst === true;
  const reservedOperator = state.operatorFirst ? Math.max(0, Math.floor(opts.reservedOperator ?? 0)) : 0;
  // Reservations must leave at least one slot for agent work and one for
  // background work, or under a tiny budget it could never run at all.
  state.reservedOperator = budget === null ? reservedOperator : Math.min(reservedOperator, budget - 1);
  state.reservedInteractive =
    budget === null ? reserved : Math.max(0, Math.min(reserved, budget - state.reservedOperator - 1));
  if (!state.operatorFirst && state.operatorWaiters.length > 0) {
    // Switched off while operator turns wait: they keep their place ahead of
    // the interactive queue, now as ordinary interactive turns.
    state.interactiveWaiters = [...state.operatorWaiters, ...state.interactiveWaiters];
    state.operatorWaiters = [];
  }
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
    const existing = state.holds.get(cleaned);
    if (existing && state.holds.delete(cleaned)) {
      diag.info(`turn budget hold cleared: ${cleaned}`);
      pump();
      notifyChanged();
      emitTurnHoldCleared(existing);
    }
    return;
  }
  const existing = state.holds.get(cleaned);
  if (existing && existing.reason === reason) {
    return;
  }
  const hold: TurnHold = {
    key: cleaned,
    reason,
    sinceMs: existing?.sinceMs ?? Date.now(),
    episodeId: existing?.episodeId ?? (state.nextHoldEpisodeId += 1),
  };
  state.holds.set(cleaned, hold);
  diag.info(`turn budget hold set: ${cleaned} (${reason})`);
  notifyChanged();
  if (!existing && state.backgroundWaiters.length > 0) {
    for (const waiter of state.backgroundWaiters) {
      emitTurnHeld(hold, waiter);
    }
  }
}

/** Take a waiter off whichever queue holds it, and off its session's counts. */
function removeWaiter(waiter: Waiter): void {
  // By the live queues: `configureTurnBudget` may have moved it, and a runtime reset has dropped it with its counts.
  const queue = [
    state.operatorWaiters,
    state.interactiveWaiters,
    state.priorityBackgroundWaiters,
    state.backgroundWaiters,
  ].find((waiters) => waiters.includes(waiter));
  if (!queue) {
    return;
  }
  queue.splice(queue.indexOf(waiter), 1);
  adjustSessionWaitCount(state.allWaitersBySession, waiter.request.sessionKey, -1);
  if (queue === state.backgroundWaiters) {
    adjustSessionWaitCount(state.backgroundWaitersBySession, waiter.request.sessionKey, -1);
  }
  notifyChanged();
}

/**
 * Acquire one executing-turn slot; resolves when the turn may run. The
 * returned release function is idempotent. Callers MUST release in a
 * finally block around the whole turn body.
 *
 * With a `withdrawSignal`, a turn still waiting when it aborts leaves the
 * queue and the promise rejects with CommandLaneWithdrawnError, as a lane's
 * own signal does. A slot already granted is the caller's: it must check the
 * signal itself, and release.
 */
export function acquireTurnSlot(requested: TurnSlotRequest, withdrawSignal?: AbortSignal): Promise<() => void> {
  if (withdrawSignal?.aborted) {
    return Promise.reject(new CommandLaneWithdrawnError(requested.lane));
  }
  // The operator's own message is interactive work that goes first.
  const operator = state.operatorFirst && requested.operator === true;
  const request: TurnSlotRequest =
    operator && requested.class !== "interactive" ? { ...requested, class: "interactive" } : requested;
  const makeRelease = (cls: TurnClass, asOperator: boolean): (() => void) => {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (cls === "interactive") {
        state.executingInteractive = Math.max(0, state.executingInteractive - 1);
        if (asOperator) {
          state.executingOperator = Math.max(0, state.executingOperator - 1);
        }
      } else {
        state.executingBackground = Math.max(0, state.executingBackground - 1);
      }
      pump();
      notifyChanged();
    };
  };

  const canStart = operator
    ? canDispatchOperator()
    : request.class === "interactive"
      ? canDispatchInteractive()
      : canDispatchBackground(request.priority === true);
  if (canStart) {
    if (request.class === "interactive") {
      state.executingInteractive += 1;
      if (operator) {
        state.executingOperator += 1;
      }
    } else {
      state.executingBackground += 1;
    }
    notifyChanged();
    return Promise.resolve(makeRelease(request.class, operator));
  }

  return new Promise<() => void>((resolve, reject) => {
    const onWithdraw = (): void => {
      removeWaiter(waiter);
      reject(new CommandLaneWithdrawnError(request.lane));
    };
    const waiter: Waiter = {
      request,
      enqueuedAtMs: Date.now(),
      grant: () => {
        withdrawSignal?.removeEventListener("abort", onWithdraw);
        resolve(makeRelease(request.class, operator));
      },
    };
    withdrawSignal?.addEventListener("abort", onWithdraw, { once: true });
    let heldBy: TurnHold | undefined;
    if (operator) {
      state.operatorWaiters.push(waiter);
    } else if (request.class === "interactive") {
      state.interactiveWaiters.push(waiter);
    } else if (request.priority === true) {
      state.priorityBackgroundWaiters.push(waiter);
    } else {
      state.backgroundWaiters.push(waiter);
      adjustSessionWaitCount(state.backgroundWaitersBySession, request.sessionKey, 1);
      heldBy = primaryHold(state.holds);
    }
    adjustSessionWaitCount(state.allWaitersBySession, request.sessionKey, 1);
    diag.info(
      `turn queued: class=${request.class}${operator ? " operator" : ""} lane=${request.lane ?? "?"} ` +
        `executing=${executingTotal()}/${state.budget ?? "∞"} ` +
        `waiting=${waitingTotal()}` +
        (state.holds.size > 0 ? ` held=[${[...state.holds.keys()].join(",")}]` : ""),
    );
    notifyChanged();
    if (heldBy) {
      emitTurnHeld(heldBy, waiter);
    }
  });
}

/**
 * Wrap a turn task so it holds a slot for exactly its own execution. A null
 * request (exempt lane) returns the task untouched. The slot is acquired
 * INSIDE the caller's lane task, so a waiting turn occupies its global-lane
 * slot while queued — that is deliberate: lanes bound shape, the budget
 * bounds actual execution, and no cross-lane pump condition exists to
 * deadlock (#223 design note).
 *
 * `withdrawSignal` is read as each wait begins (see `acquireTurnSlot`), so a
 * task that runs twice can be withdrawable the second time only.
 */
export function withTurnSlot<T>(
  request: TurnSlotRequest | null,
  task: () => Promise<T>,
  withdrawSignal?: () => AbortSignal | undefined,
): () => Promise<T> {
  if (!request) {
    return task;
  }
  return async () => {
    // Counters only (infra/queue-metrics.ts): the wait for a slot, and the turn's time holding it.
    const series =
      request.operator === true && state.operatorFirst
        ? TURN_SLOT_OPERATOR_SERIES
        : request.class === "interactive"
          ? TURN_SLOT_INTERACTIVE_SERIES
          : TURN_SLOT_BACKGROUND_SERIES;
    const enqueuedAt = Date.now();
    queueEnqueued(series);
    let release: () => void;
    try {
      release = await acquireTurnSlot(request, withdrawSignal?.());
    } catch (error) {
      queueDropped(series);
      throw error;
    }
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
  // Operator, then interactive waiters dispatch first, so they hold the leading positions.
  for (const waiter of state.operatorWaiters) {
    waiting.push({
      class: "interactive",
      sessionKey: waiter.request.sessionKey,
      lane: waiter.request.lane,
      runId: waiter.request.runId,
      enqueuedAtMs: waiter.enqueuedAtMs,
      position: position++,
      operator: true,
    });
  }
  for (const waiter of state.interactiveWaiters) {
    waiting.push({
      class: waiter.request.class,
      sessionKey: waiter.request.sessionKey,
      lane: waiter.request.lane,
      runId: waiter.request.runId,
      enqueuedAtMs: waiter.enqueuedAtMs,
      position: position++,
      ...(waiter.request.operator === true ? { operator: true } : {}),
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
    mode: state.mode,
    budget: state.budget,
    reservedInteractive: state.reservedInteractive,
    reservedOperator: state.reservedOperator,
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

/** How full the one limit is, for `system.queues.status` and the resource status tool: counts only, no keys. */
export type TurnLimitSummary = {
  mode: TurnLimitMode;
  limit: number | null;
  reservedInteractive: number;
  reservedOperator: number;
  executing: { total: number; interactive: number; background: number };
  waiting: { total: number; operator: number; interactive: number; background: number };
  /** executing / limit (1 is full); null with no limit. */
  full: number | null;
  /** Keys of the holds pausing background work. */
  holds: string[];
};

/** Pure. The summary of one snapshot. */
export function summariseTurnBudget(snapshot: TurnBudgetSnapshot): TurnLimitSummary {
  const operator = snapshot.waiting.filter((w) => w.operator === true).length;
  const interactive = snapshot.waiting.filter((w) => w.class === "interactive").length - operator;
  const background = snapshot.waiting.filter((w) => w.class === "background").length;
  return {
    mode: snapshot.mode,
    limit: snapshot.budget,
    reservedInteractive: snapshot.reservedInteractive,
    reservedOperator: snapshot.reservedOperator,
    executing: snapshot.executing,
    waiting: { total: snapshot.waiting.length, operator, interactive, background },
    full: snapshot.budget === null ? null : Math.round((snapshot.executing.total / snapshot.budget) * 100) / 100,
    holds: snapshot.holds.map((hold) => hold.key),
  };
}

/**
 * Under the one limit, the most background turns that may run at once; null
 * under "lanes" or with no budget. The load governor narrows the opened-up
 * `subagent` lane from this rather than from its nominal width, so conserve
 * still halves background work (infra/resource-governor.ts).
 */
export function oneLimitBackgroundCap(): number | null {
  return state.operatorFirst ? backgroundCap() : null;
}

/**
 * The one limit's width for the session-input queue's dispatch (Frank, 24 Nov
 * 2026, 12:54): under the one limit it hands over as many inputs at once as
 * the limit allows turns to run, so its fixed 2 no longer holds teammate
 * messages back; null under "lanes", where it keeps its 2. Dispatch only
 * starts a turn: the turn still waits here for a slot, so nothing is counted
 * twice.
 */
export function oneLimitWidth(): number | null {
  return state.operatorFirst ? state.budget : null;
}

/** Whether the one turn limit is on (`turnLimitMode` "global"), under which the operator's own messages go first (#224b). */
export function isTurnLimitOperatorFirst(): boolean {
  return state.operatorFirst;
}

/** O(1) lookup: active hold pausing a queued background turn for this session, if any. */
export function getTurnHoldForSession(sessionKey: string | undefined): SessionTurnHold | undefined {
  if (state.holds.size === 0) {
    return undefined;
  }
  const key = sessionKey?.trim();
  if (!key || (state.backgroundWaitersBySession.get(key) ?? 0) <= 0) {
    return undefined;
  }
  const hold = primaryHold(state.holds);
  if (!hold) {
    return undefined;
  }
  return {
    key: hold.key,
    pauseReason: pauseReasonForHoldKey(hold.key),
    reason: hold.reason,
    sinceMs: hold.sinceMs,
  };
}

/** O(1) lookup: whether this session currently has any turn waiting in the turn budget. */
export function isSessionWaitingInTurnBudget(sessionKey: string | undefined): boolean {
  const key = sessionKey?.trim();
  return Boolean(key && (state.allWaitersBySession.get(key) ?? 0) > 0);
}

/** Whether this session has a turn waiting in the turn budget that was not stopped: one that works once it has its place. */
export function isSessionWaitingForTurnPlace(sessionKey: string | undefined): boolean {
  const key = sessionKey?.trim();
  if (!key || !isSessionWaitingInTurnBudget(key)) {
    return false;
  }
  return [
    state.operatorWaiters,
    state.interactiveWaiters,
    state.priorityBackgroundWaiters,
    state.backgroundWaiters,
  ].some((waiters) =>
    waiters.some(({ request }) => request.sessionKey?.trim() === key && request.stopSignal?.aborted !== true),
  );
}

/** Whether this run waits in the turn budget now. */
export function isRunWaitingForTurnPlace(runId: string): boolean {
  return [
    state.operatorWaiters,
    state.interactiveWaiters,
    state.priorityBackgroundWaiters,
    state.backgroundWaiters,
  ].some((waiters) => waiters.some(({ request }) => request.runId === runId));
}

/** Subscribe to queue changes (dispatch, release, hold, resize). */
export function onTurnBudgetChange(cb: () => void): () => void {
  state.changeSubscribers.add(cb);
  return () => state.changeSubscribers.delete(cb);
}

/** Subscribe to background turns blocked under an active hold (no polling). */
export function onTurnHeld(cb: (event: TurnHeldEvent) => void): () => void {
  state.heldSubscribers.add(cb);
  return () => state.heldSubscribers.delete(cb);
}

/** Subscribe to a named hold clearing (episode end). */
export function onTurnHoldCleared(cb: (event: TurnHoldClearedEvent) => void): () => void {
  state.holdClearedSubscribers.add(cb);
  return () => state.holdClearedSubscribers.delete(cb);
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
  state.executingOperator = 0;
  state.executingInteractive = 0;
  state.executingBackground = 0;
  state.operatorWaiters = [];
  state.interactiveWaiters = [];
  state.priorityBackgroundWaiters = [];
  state.backgroundWaiters = [];
  state.backgroundWaitersBySession.clear();
  state.allWaitersBySession.clear();
  notifyChanged();
}

/** Test-only: reset every counter, queue and hold. */
export function resetTurnBudgetForTests(): void {
  state.mode = "lanes";
  state.operatorFirst = false;
  state.reservedOperator = 0;
  state.executingOperator = 0;
  state.budget = null;
  state.reservedInteractive = 0;
  state.executingInteractive = 0;
  state.executingBackground = 0;
  // Grant leftover waiters so dangling test promises settle.
  for (const waiter of [
    ...state.operatorWaiters,
    ...state.interactiveWaiters,
    ...state.priorityBackgroundWaiters,
    ...state.backgroundWaiters,
  ]) {
    waiter.grant();
  }
  state.operatorWaiters = [];
  state.interactiveWaiters = [];
  state.priorityBackgroundWaiters = [];
  state.backgroundWaiters = [];
  state.backgroundWaitersBySession.clear();
  state.allWaitersBySession.clear();
  state.holds.clear();
  state.nextHoldEpisodeId = 0;
  state.changeSubscribers.clear();
  state.heldSubscribers.clear();
  state.holdClearedSubscribers.clear();
}
