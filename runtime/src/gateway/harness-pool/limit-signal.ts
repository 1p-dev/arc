/**
 * What a refusal from a provider says about the account that got it.
 *
 * How a usage limit is worded on the wire is the provider's own knowledge, so the reading is the provider plugin's
 * (`readAccountLimit`, `plugins/types.ts`): Anthropic's reads its plan-limit headers, and another provider's reads its
 * own. What stays here is what is true of any provider: a refusal the provider has no reading of is a burst when the
 * runtime's own classifier calls it a genuine rate limit, and otherwise no limit at all. The resting mark and the walk
 * never learn a provider's wire.
 */

import { isCooldownWorthyRateLimitClassification } from "../../agents/cooldown/failure-signal.js";
import { classifyFailoverReasonFromHttpStatus } from "../../agents/pi-embedded-helpers/errors.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readProviderAccountLimitWithPlugin } from "../../plugins/provider-runtime.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type AccountLimit =
  /** The provider named a window that covers the whole account, and when it resets. */
  | { kind: "account"; until: number; reason: string }
  /** The limit is on one model of the account (a weekly window of one model): the account serves the others, and is not rested. */
  | { kind: "model" }
  /** A genuine rate limit with no window stated: the runtime's burst rule (`cooldown/strategies/generic.ts`) decides. */
  | { kind: "burst" }
  /** Not a usage limit: a throttle, an auth refusal, anything the walk already handles. */
  | { kind: "none" };

export type Refusal = { status: number; headers: Headers; body: string };

export function readAccountLimit(params: {
  provider: string;
  refusal: Refusal;
  cfg?: PlayerOneConfig;
  now: number;
}): AccountLimit {
  const { provider, refusal, now } = params;
  let stated: ReturnType<typeof readProviderAccountLimitWithPlugin>;
  try {
    stated = readProviderAccountLimitWithPlugin({
      provider,
      config: params.cfg,
      context: { provider, status: refusal.status, headers: refusal.headers, body: refusal.body, now },
    });
  } catch (error) {
    // A provider whose reader fails still has the generic reading; the refusal is relayed either way.
    log.warn(`evt=harness-pool-limit-reader-failed provider=${provider} error=${String(error)}`);
  }
  if (stated?.kind === "account" && Number.isFinite(stated.until) && stated.until > now) {
    return { kind: "account", until: stated.until, reason: stated.reason };
  }
  if (stated?.kind === "model") {
    return { kind: "model" };
  }
  if (stated) {
    return { kind: "burst" };
  }
  const reason = classifyFailoverReasonFromHttpStatus(refusal.status, refusal.body);
  return isCooldownWorthyRateLimitClassification(reason, refusal.body) ? { kind: "burst" } : { kind: "none" };
}
