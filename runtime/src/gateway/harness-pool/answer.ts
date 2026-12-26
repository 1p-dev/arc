/**
 * The answer a harness gets when its pool has no account to serve it until one returns: a clean limit, 429 with
 * `Retry-After` from the earliest reset, never a 502.
 *
 * Measured on Claude Code 2.1.215 behind acpx (17 Nov 2026): a 429 whose `Retry-After` is long (18000 s) ends the turn
 * at once with the refusal's own message, where a short one (2 s) is retried with a growing backoff, and a plan-limit
 * header set with no `Retry-After` is retried too. So the reset goes in `Retry-After` and nothing else is needed: a
 * reset hours away ends the turn cleanly for the session's wait to resume, and one a few seconds away is waited out by
 * the harness itself. The surface puts the message in its own wire's error body.
 *
 * The message names the limit by the reason the account rested for, in the words the rest of the runtime uses for it
 * (`usageCooldownReasonLabel`), so a rest the runtime inferred from a burst of rate limits is not called a usage limit.
 * It names no account: a harness is not told whose sign-in it runs on.
 */

import { usageCooldownReasonLabel } from "../../agents/auth-profiles/usage.js";
import { providerDisplayName } from "../../agents/providers/provider-issue.js";
import { formatDurationCompact } from "../../infra/format-time/format-duration.js";

/** For a pool-bound API key's caller, who may not be the owner: what allows an answer, naming no account. */
export const POOL_CHAT_OFF_NOTICE =
  "No account in this API key's pool can answer right now. Switching Chat on for the pool's pay-per-use account in Accounts & Pools allows it.";

export type PoolLimit = {
  provider: string;
  /** When the first account that could serve is usable again (ms). */
  until: number;
  /** The cooldown store's name for what rested it (`5h-limit`, `weekly-limit`, `rate-limit-burst`, ...). */
  reason?: string;
  /** `account`: the harness waits on the one account it is on. `pool`: every account it may use is resting. */
  scope: "account" | "pool";
};

export type PoolLimitAnswer = { status: 429; retryAfterSeconds: number; message: string };

export function poolLimitAnswer(limit: PoolLimit, now: number): PoolLimitAnswer {
  const waitMs = Math.max(1000, limit.until - now);
  const when = `${new Date(limit.until).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const returns = `usable again in ${formatDurationCompact(waitMs) ?? "a moment"} (${when})`;
  const label = providerDisplayName(limit.provider);
  const reached = usageCooldownReasonLabel(limit.reason);
  return {
    status: 429,
    retryAfterSeconds: Math.ceil(waitMs / 1000),
    message:
      limit.scope === "account"
        ? `The ${label} account this harness is on reached its ${reached}, and its routing waits for the reset. It is ${returns}.`
        : `Every ${label} account this harness may use is resting. The first to return reached its ${reached} and is ${returns}.`,
  };
}
