/**
 * Where a harness conversation starts: the account placer's answer at the conversation's first request (account
 * placement part 5). The placer is part 4's, shared with Arc's own sessions; it picks among the harness's own list,
 * spread by default, and counts its own placements so sessions started together land apart. This module is the one
 * seam the pool calls it through, so the pool knows nothing of its strategy.
 *
 * Until a placer is set, none answers, and a new conversation takes its list's first usable account, as before.
 * A placer that throws, or names an account outside the list, is no answer: placement never turns a request away.
 */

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
  now: number;
  /** The session's role in its arc, for a strategy that keeps room for managers. */
  role?: string;
  /** The session placed, for the placer's own log. */
  sessionKey: string;
};

export type HarnessPlacer = (params: HarnessPlacement) => string | undefined;

let placer: HarnessPlacer | undefined;

/** Set the placer the pool asks. Undefined: none, the list's first usable account. */
export function setHarnessPlacer(next: HarnessPlacer | undefined): void {
  placer = next;
}

export const setHarnessPlacerForTests = setHarnessPlacer;

/** The account the placer gives a new conversation, when it gives one of the harness's own list. */
export function placeHarnessAccount(params: HarnessPlacement): string | undefined {
  if (!placer || params.listed.length === 0) {
    return undefined;
  }
  try {
    const placed = placer(params);
    if (placed && params.listed.includes(placed)) {
      log.info(`evt=harness-pool-placed session=${params.sessionKey} provider=${params.provider} profile=${placed}`);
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
