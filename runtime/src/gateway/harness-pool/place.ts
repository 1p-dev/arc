/**
 * Where a harness conversation starts: the account placer's answer at the conversation's first request (account
 * placement part 5). The placer is part 4's, shared with Arc's own sessions; it picks among the harness's own list,
 * spread by default, and counts its own placements so sessions started together land apart. This module is the one
 * seam the pool calls it through, so the pool knows nothing of its strategy.
 *
 * The placer is `placeSessionAccount` (`agents/auth-profiles/place-session-account.ts`) over the harness's own list,
 * so harness starts and Arc's own sessions share one count of recent placements. A placer that throws, or names an
 * account outside the list, is no answer: placement never turns a request away, and the conversation takes its list's
 * first usable account, as before.
 */

import {
  liveDeps,
  placeSessionAccount,
  type SessionPlacementDeps,
} from "../../agents/auth-profiles/place-session-account.js";
import { formatPlacementWhy, type PlacementWhy } from "../../agents/auth-profiles/placer.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type HarnessPlacement = {
  store: AuthProfileStore;
  provider: string;
  cfg?: PlayerOneConfig;
  /** The harness's own list of this provider's accounts, in the operator's order: the only candidates. */
  listed: readonly string[];
  /** Bound Account Pool id, when the harness runs on a pool (so per-pool placement override applies). */
  poolId?: string;
  now: number;
  /** The session's role in its arc, for a strategy that keeps room for managers. */
  role?: string;
  /** The session placed, for the placer's own log. */
  sessionKey: string;
  /** Optional placement dependency overrides for deterministic tests. */
  deps?: Partial<SessionPlacementDeps>;
  /** Told why the placer chose, for the placement log. */
  explain?: (why: PlacementWhy) => void;
};

export type HarnessPlacer = (params: HarnessPlacement) => string | undefined;

/** Part 4's placer, over the harness's own list; a manager's session may take a reserved account. */
const defaultPlacer: HarnessPlacer = (params) =>
  placeSessionAccount({
    store: params.store,
    provider: params.provider,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    listed: params.listed,
    ...(params.poolId ? { poolId: params.poolId } : {}),
    now: params.now,
    mayUseReserved: params.role === "manager",
    ...(params.explain ? { explain: params.explain } : {}),
    ...(params.deps ? { deps: { ...liveDeps(params.cfg), ...params.deps } } : {}),
  });

let placer: HarnessPlacer = defaultPlacer;

/** The log fields for a placement's reason; empty when there is none or it cannot be written. Never throws. */
function explained(why: PlacementWhy | undefined): string {
  if (!why) {
    return "";
  }
  try {
    return ` ${formatPlacementWhy(why)}`;
  } catch {
    return " reason=unlogged";
  }
}

/** The placer the pool asks, for a test; undefined puts part 4's back. */
export function setHarnessPlacerForTests(next: HarnessPlacer | undefined): void {
  placer = next ?? defaultPlacer;
}

/** The account the placer gives a new conversation, when it gives one of the harness's own list. */
export function placeHarnessAccount(params: HarnessPlacement): string | undefined {
  if (params.listed.length === 0) {
    return undefined;
  }
  try {
    let why: PlacementWhy | undefined;
    const placed = placer({
      ...params,
      explain: (next) => {
        why = next;
        params.explain?.(next);
      },
    });
    if (placed && params.listed.includes(placed)) {
      // The reason and the candidates' readings as weighed, so a placement can be explained from the log alone.
      log.info(
        `evt=harness-pool-placed session=${params.sessionKey} provider=${params.provider} profile=${placed}${explained(why)}`,
      );
      return placed;
    }
    if (placed) {
      log.warn(
        `evt=harness-pool-placed-unlisted session=${params.sessionKey} provider=${params.provider} profile=${placed}`,
      );
    }
  } catch (error) {
    log.warn(
      `evt=harness-pool-place-failed session=${params.sessionKey} provider=${params.provider} error=${String(error)}`,
    );
  }
  return undefined;
}
