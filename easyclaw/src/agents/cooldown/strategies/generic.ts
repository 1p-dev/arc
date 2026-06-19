import type { CooldownContext, CooldownDecision, CooldownStrategy } from "../types.js";

/**
 * The fallback strategy for providers with no usage meter. It cannot see how
 * close the provider is to a limit, so it watches for sustained GENUINE rate
 * limits (transient throttles are already filtered out upstream -- see
 * `failure-signal.ts`) and trips a flat cooldown once they cluster.
 *
 * Trip condition: 3 genuine rate-limits within a rolling 2-minute window -> a
 * 1-hour cooldown.
 */

export const GENERIC_RATE_LIMIT_THRESHOLD = 3;
export const GENERIC_RATE_LIMIT_WINDOW_MS = 2 * 60_000;
export const GENERIC_COOLDOWN_MS = 60 * 60_000;

export const genericStrategy: CooldownStrategy = {
  id: "generic",
  evaluate(ctx: CooldownContext): CooldownDecision | null {
    const events = ctx.rateLimitEvents ?? [];
    const cutoff = ctx.now - GENERIC_RATE_LIMIT_WINDOW_MS;
    let recent = 0;
    for (const event of events) {
      if (event.at >= cutoff && event.at <= ctx.now) {
        recent += 1;
      }
    }
    if (recent < GENERIC_RATE_LIMIT_THRESHOLD) {
      return null;
    }
    return {
      until: ctx.now + GENERIC_COOLDOWN_MS,
      reason: "rate-limit-burst",
      scope: "rate-limit",
    };
  },
};
