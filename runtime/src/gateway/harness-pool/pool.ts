/**
 * One harness request's view of its pool of accounts.
 *
 * The pool is not stored anywhere: it is the routing system's own placement and cooldown (`standing.ts`), read for the
 * harness the request's key names. What this module adds is only what a harness needs on top of a chat turn's choice:
 *
 *  - sticky: the key keeps the account it is on while that account is usable (`sticky.ts`);
 *  - at a limit, the option on the rule for scope `harness:<name>` (`limit-option.ts`): `fallover` walks on to the next
 *    account, `wait` stays on the account and answers the limit with its reset;
 *  - when no account can serve until one returns, a clean limit answer (`answer.ts`), and the session recorded as
 *    waiting (`waiting.ts`) for the heartbeat that resumes it.
 *
 * A request whose key is not a harness's (an ordinary completions key) gets the inactive pool: no preference, no
 * answer of its own, the endpoint as it was.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit } from "../../config/types.model-routing.js";
import type { PoolLimit } from "./answer.js";
import { type HarnessCaller, resolveHarnessCaller } from "./caller.js";
import { readHarnessOnLimit } from "./limit-option.js";
import type { AccountRest } from "./resting.js";
import type { PoolStanding } from "./standing.js";
import { rememberStickyAccount, stickyAccountOf } from "./sticky.js";
import { clearSessionWaiting, recordSessionWaiting } from "./waiting.js";

/** What the account walk takes from the pool. */
export type PoolWalkOptions = {
  /** The account the key is on: used while it is usable. */
  preferredProfile?: string;
  /** Wait mode: the only account to try. A walk that cannot serve from it ends rather than moving on. */
  restrictTo?: string;
  /** Whether a pool whose every account is resting may spend one request on a resting account. A harness's does not: it says so instead. */
  probeCooled: boolean;
};

export type HarnessPool = {
  readonly caller: HarnessCaller | undefined;
  readonly onLimit: RoutingOnLimit;
  readonly walkOptions: PoolWalkOptions;
  /** An account met a limit and rests. In wait mode this is the answer: the session stays on that account. */
  limitMet: (profileId: string, rest: AccountRest) => PoolLimit | undefined;
  /** An account served the request: the key stays on it, and a session that was waiting is running again. */
  served: (profileId: string | undefined) => Promise<void>;
  /** The walk ended with no account to serve: the limit to answer, when the pool is out until one returns. */
  limitAtEnd: (standing: PoolStanding, lastWasLimit: boolean) => PoolLimit | undefined;
  /** The limit is being answered: the session is waiting for it. */
  announce: (limit: PoolLimit, now: number) => Promise<void>;
};

const INACTIVE: HarnessPool = {
  caller: undefined,
  onLimit: DEFAULT_ON_LIMIT,
  walkOptions: { probeCooled: true },
  limitMet: () => undefined,
  served: async () => {},
  limitAtEnd: () => undefined,
  announce: async () => {},
};

export function openHarnessPool(params: {
  apiKeyId: string | undefined;
  provider: string;
  cfg?: PlayerOneConfig;
  caller?: HarnessCaller;
}): HarnessPool {
  const caller = params.caller ?? resolveHarnessCaller(params.apiKeyId);
  if (!caller) {
    return INACTIVE;
  }
  const { provider } = params;
  const onLimit = readHarnessOnLimit(caller.harness, params.cfg);
  const sticky = stickyAccountOf(caller.keyId, provider);
  const waits = onLimit === "wait";
  return {
    caller,
    onLimit,
    walkOptions: {
      ...(sticky ? { preferredProfile: sticky } : {}),
      ...(waits && sticky ? { restrictTo: sticky } : {}),
      probeCooled: false,
    },
    limitMet: (profileId, rest) => {
      if (!waits) {
        return undefined;
      }
      // The session stays on this account: its next request finds the account resting and is answered without a call.
      rememberStickyAccount(caller.keyId, provider, profileId);
      return { provider, until: rest.until, ...(rest.reason ? { reason: rest.reason } : {}) };
    },
    served: async (profileId) => {
      if (!profileId) {
        return;
      }
      rememberStickyAccount(caller.keyId, provider, profileId);
      if (caller.waitingUntil !== undefined) {
        await clearSessionWaiting(caller.sessionKey);
      }
    },
    limitAtEnd: (standing, lastWasLimit) => {
      if (!lastWasLimit) {
        return undefined;
      }
      const own = waits && sticky ? standing.accounts.find((account) => account.profileId === sticky) : undefined;
      if (own?.restingUntil) {
        return { provider, until: own.restingUntil, ...(own.reason ? { reason: own.reason } : {}) };
      }
      if (standing.allResting && standing.earliestReturn !== undefined) {
        const first = standing.accounts.find((account) => account.restingUntil === standing.earliestReturn);
        return { provider, until: standing.earliestReturn, ...(first?.reason ? { reason: first.reason } : {}) };
      }
      return undefined;
    },
    announce: (limit, now) => recordSessionWaiting(caller.sessionKey, limit, now),
  };
}
