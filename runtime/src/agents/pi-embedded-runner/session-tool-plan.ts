/**
 * The run tool plan, remembered for the life of a session.
 *
 * Decision 3 of the deferred-universe plan: the universe is derived once, at
 * the session's first turn, and re-derived only when the agent's allowlist or
 * the registry changes, which costs one accepted re-cache. The derivation is
 * pure, so re-running it every turn yields the same plan while its inputs hold;
 * this module turns that into an explicit contract by keeping the FIRST plan
 * for a fingerprint and handing the same frozen object back, and by saying so
 * in the journal on the turn a fingerprint actually moves.
 *
 * The store is held through `resolveGlobalSingleton`. A plain module-scoped Map
 * is not enough: plugin double-evaluation gives this codebase two copies of a
 * module graph, and a second copy of a per-session store is silently empty. The
 * July 2026 `tools_load` dispatch incident was exactly that, and the symptom
 * there was also "works, but the state I stored is not the state I read".
 */
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { ToolVisibilityTurnInputs, TurnToolUniverseOptions } from "../tools/policy/turn-allow-list.js";
import { resolveTurnToolPlan } from "../tools/policy/turn-allow-list.js";
import { INERT_RUN_TOOL_PLAN, type RunToolPlan } from "./run-tool-plan.js";

const log = createSubsystemLogger("agent/session-tool-plan");

/**
 * Sessions outlive turns but not the process, and nothing here is load-bearing
 * once a session goes quiet, so the store is capped and evicts oldest-first.
 * Losing an entry costs a re-derivation that returns the same plan.
 */
const MAX_REMEMBERED_SESSIONS = 512;

const STORE_KEY = Symbol.for("player-one.pi-embedded-runner.session-tool-plan.v1");

interface RememberedPlan {
  fingerprint: string;
  plan: RunToolPlan;
}

function store(): Map<string, RememberedPlan> {
  return resolveGlobalSingleton(STORE_KEY, () => new Map<string, RememberedPlan>());
}

/**
 * Derive this turn's plan and reconcile it with what the session already has.
 *
 * Returns the remembered plan while the fingerprint holds, so the `tools` array
 * is byte-identical turn after turn, and a freshly derived one when it moves.
 */
export function resolveSessionToolPlan(params: {
  sessionKey: string | undefined;
  inputs: ToolVisibilityTurnInputs | undefined;
  options: TurnToolUniverseOptions;
  /** Engram and other clamped surfaces never declare a universe. */
  eligible: boolean;
}): RunToolPlan {
  if (!params.eligible || !params.inputs) {
    return INERT_RUN_TOOL_PLAN;
  }
  const fresh = resolveTurnToolPlan(params.inputs, params.options);
  const sessionKey = params.sessionKey;
  if (!sessionKey) {
    return fresh;
  }
  const remembered = store();
  const previous = remembered.get(sessionKey);
  if (previous && previous.fingerprint === fresh.fingerprint) {
    return previous.plan;
  }
  // One line per session, not per turn: it is how a live soak proves the plan
  // is active for a run at all, and how a re-derivation (the one accepted
  // re-cache) is told apart from a cache miss with another cause.
  const shape = `kernel=${fresh.kernel.length} deferred=${fresh.deferred.length} fingerprint=${fresh.fingerprint || "-"}`;
  log.info(
    previous
      ? `run tool plan re-derived for ${sessionKey}: ${shape} ` +
          `(was deferred=${previous.plan.deferred.length}); the tools array changes once on ` +
          "this turn, so this turn re-caches the prefix"
      : `run tool plan for ${sessionKey}: ${fresh.enabled ? "active" : "inert"} ${shape}`,
  );
  if (remembered.size >= MAX_REMEMBERED_SESSIONS && !remembered.has(sessionKey)) {
    const oldest = remembered.keys().next();
    if (!oldest.done) {
      remembered.delete(oldest.value);
    }
  }
  remembered.set(sessionKey, { fingerprint: fresh.fingerprint, plan: fresh });
  return fresh;
}

/** Test seam: drop what the process remembers. */
export function __resetSessionToolPlansForTest(): void {
  store().clear();
}
