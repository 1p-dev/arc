/**
 * The turn a side call is made for, as the two key doors read it (T-1207, "Other people's use covers side calls"): the
 * provider access seam (`providers/provider-access.ts`) and chat's key lookup (`model-auth.ts`).
 *
 * A run holds its turn's context for everything it awaits (`runInTurnUseScope`, entered where the run starts beside
 * `holdRunTurnOrigin`), so a tool or a plugin that asks for a key far from the run is judged by the run's turn without
 * carrying it. A call made after the run returns, or outside any run (a spoken reply, the voice tunnel, an HTTP route),
 * passes the turn's context itself. A caller outside any turn (the operator's screens and RPCs, boot, discovery, probes)
 * says so with `OUTSIDE_ANY_TURN`, named in `side-call-turn-context.guard.test.ts` with its reason.
 *
 * NO CONTEXT IS NEVER NO CHECK: a call that passes nothing, inside no run, is judged as an unknown turn
 * (`UNKNOWN_TURN_USE_CONTEXT`: outside, as an unstamped turn is; Frank, 24 Nov 2026).
 *
 * THE POOL RIDES THE TURN (`TurnUseContext.poolId`): the pool the run resolved is carried by the same context, captured
 * in the caller's context and entered again inside a lane's task as the turn is, and the access seam hands it to the
 * account selector, so a side call is paid from the chat's own pool. A context with no pool reads Default Pool, as a
 * call with no turn does; no pool is ever guessed.
 *
 * NOTHING WIDENS A RUN'S TURN: inside a run, what a caller passes is joined with the run's own context, each flag the
 * stricter of the two, so a context read from a stale row (or `OUTSIDE_ANY_TURN`) never lets an outsider's run use an
 * account its turn may not. Outside a run, what the caller passes is the turn; a flag it leaves out reads as an unknown
 * turn's (outside, not unattended), and only the one `OUTSIDE_ANY_TURN` value, by identity, reads as no turn.
 *
 * A leaf: the turn context's canon and the global-singleton helper only, so both doors can import it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { type TurnUseContext, UNKNOWN_TURN_USE_CONTEXT } from "../sessions/turn-use-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** A caller's word that the key is for no turn: the operator's own screen, boot, discovery, a probe, a sign-in. */
export type OutsideAnyTurn = { readonly outsideAnyTurn: true };

/**
 * The one value a caller outside any turn passes. Frozen, so no caller can turn it into a context, and one per process
 * (a global singleton), so a copy of this module in another bundle chunk still hands out the same value.
 */
export const OUTSIDE_ANY_TURN: OutsideAnyTurn = resolveGlobalSingleton(Symbol.for("player-one.outsideAnyTurn"), () =>
  Object.freeze({ outsideAnyTurn: true as const }),
);

/** What a caller may pass as the turn a key is for: its context (or part of one), or that it is for no turn. */
export type TurnContextInput = Partial<TurnUseContext> | OutsideAnyTurn;

/**
 * Pure. Whether the input is the "for no turn" word: the one frozen value by identity, never an object that only looks
 * like it. A look-alike (`{ outsideAnyTurn: true }` written out) is read as a context that says nothing: an unknown turn.
 */
export function isOutsideAnyTurn(input: TurnContextInput | undefined): input is OutsideAnyTurn {
  return input === OUTSIDE_ANY_TURN;
}

/** No turn: nothing outside, nothing unattended (the operator's own call). */
const NO_TURN_CONTEXT: TurnUseContext = Object.freeze({ unattended: false, outside: false });

const turnUseScope = resolveGlobalSingleton(
  Symbol.for("player-one.turnUseScope"),
  () => new AsyncLocalStorage<TurnUseContext>(),
);

/**
 * Runs `fn` with `context` as the turn of every key asked for in it, awaited work included. A scope inside another
 * joins the outer one (each flag the stricter), so a nested run never widens the turn that started it.
 */
export function runInTurnUseScope<T>(context: TurnUseContext, fn: () => T): T {
  const outer = turnUseScope.getStore();
  const poolId = normalizedPoolId(context.poolId);
  const scoped = outer
    ? joinTurnUseContexts(outer, context)
    : { unattended: context.unattended, outside: context.outside, ...(poolId ? { poolId } : {}) };
  return turnUseScope.run(Object.freeze(scoped), fn);
}

/**
 * Runs `fn` for no turn, leaving any run's scope: for work whose result describes the operator's own install and is
 * kept beyond one turn (a shared cache's fill, a screen's payload), so a run that happens to start it never shapes what
 * the operator later sees. Nothing it reads may serve a turn: a key handed out in it is for the listing alone. Only the
 * files the guard names as outside any turn call it (`side-call-turn-context.guard.test.ts`).
 */
export function runOutsideAnyTurn<T>(fn: () => T): T {
  return turnUseScope.run(NO_TURN_CONTEXT, fn);
}

/**
 * Leaves any ambient turn-use scope while scheduling or draining detached work (such as another session's queued
 * wake in `session-input/service.ts`, T-1208), so a sender's AsyncLocalStorage never bleeds into a woken run. Unlike
 * `runOutsideAnyTurn`, this clears the store to `undefined` rather than `NO_TURN_CONTEXT`: any unscoped key call
 * still fails closed as `UNKNOWN_TURN_USE_CONTEXT` (outside), while a woken run that enters `runInTurnUseScope` for
 * its own durable turn is judged by that turn alone. Only files listed in `WIDENERS` call it
 * (`side-call-turn-context.guard.test.ts`).
 */
export function withoutTurnUseScope<T>(fn: () => T): T {
  return turnUseScope.exit(fn);
}

/** The turn context of the run this call is made in, or undefined outside any run. */
export function currentTurnUseScope(): TurnUseContext | undefined {
  const scoped = turnUseScope.getStore();
  return scoped ? { ...scoped } : undefined;
}

/**
 * Pure. Each flag the stricter of the two. The pool is the first one known, `a`'s (the run's own) before `b`'s: a call
 * made inside a run never moves to another pool by what it passes, as it never widens the run's turn.
 */
function joinTurnUseContexts(a: TurnUseContext, b: TurnUseContext): TurnUseContext {
  const poolId = normalizedPoolId(a.poolId) ?? normalizedPoolId(b.poolId);
  return {
    unattended: a.unattended || b.unattended,
    outside: a.outside || b.outside,
    ...(poolId ? { poolId } : {}),
  };
}

/** Pure. A pool id as the pool store keys it, or undefined when there is none. */
function normalizedPoolId(poolId: string | undefined): string | undefined {
  return poolId?.trim().toLowerCase() || undefined;
}

/**
 * Pure. A context a caller passed, with what it leaves out read as an unknown turn does: outside unless it says
 * `outside: false`, and unattended only when it says so (that takes a positive fact, `UNKNOWN_TURN_USE_CONTEXT`).
 */
function passedTurnUseContext(input: TurnContextInput): TurnUseContext {
  if (isOutsideAnyTurn(input)) {
    return NO_TURN_CONTEXT;
  }
  const poolId = normalizedPoolId(input.poolId);
  return { unattended: input.unattended === true, outside: input.outside !== false, ...(poolId ? { poolId } : {}) };
}

/**
 * The turn a key is for, as both doors judge it: what the caller passed joined with the run's scope, else the
 * caller's alone, else the run's alone, else an unknown turn.
 */
export function effectiveTurnUseContext(input: TurnContextInput | undefined): TurnUseContext {
  const scoped = turnUseScope.getStore();
  const passed = input === undefined ? undefined : passedTurnUseContext(input);
  if (scoped && passed) {
    return joinTurnUseContexts(scoped, passed);
  }
  if (scoped) {
    return { ...scoped };
  }
  if (passed) {
    return passed;
  }
  return { ...UNKNOWN_TURN_USE_CONTEXT };
}
