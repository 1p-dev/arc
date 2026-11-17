/**
 * The answer a harness gets when its pool has no account to serve it until one returns: a clean limit, 429 with
 * `Retry-After` from the earliest reset, never a 502.
 *
 * Measured on Claude Code 2.1.215 behind acpx (17 Nov 2026): a 429 whose `Retry-After` is long (18000 s) ends the turn
 * at once with the refusal's own message, where a short one (2 s) is retried with a growing backoff, and a plan-limit
 * header set with no `Retry-After` is retried too. So the reset goes in `Retry-After` and nothing else is needed: a
 * reset hours away ends the turn cleanly for the session's wait to resume, and one a few seconds away is waited out by
 * the harness itself. The surface puts the message in its own wire's error body.
 */

import { providerDisplayName } from "../../agents/providers/provider-issue.js";
import { formatDurationCompact } from "../../infra/format-time/format-duration.js";

export type PoolLimit = {
  provider: string;
  /** When the first account that could serve is usable again (ms). */
  until: number;
  /** The cooldown store's name for the window that rested it (`5h-limit`, `weekly-limit`, ...). */
  reason?: string;
};

export type PoolLimitAnswer = { status: 429; retryAfterSeconds: number; message: string };

export function poolLimitAnswer(limit: PoolLimit, now: number): PoolLimitAnswer {
  const waitMs = Math.max(1000, limit.until - now);
  const when = `${new Date(limit.until).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const label = providerDisplayName(limit.provider);
  return {
    status: 429,
    retryAfterSeconds: Math.ceil(waitMs / 1000),
    message: `Every ${label} account this harness may use is at its usage limit. The first is usable again in ${formatDurationCompact(waitMs) ?? "a moment"} (${when}).`,
  };
}
