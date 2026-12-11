/**
 * What a refusal from a provider says about the account that got it.
 *
 * How a usage limit is worded on the wire is the provider's own knowledge, so the reading is the provider plugin's
 * (`readAccountLimit`, `plugins/types.ts`): Anthropic's reads its plan-limit headers, and another provider's reads its
 * own. What stays here is what is true of any provider: a rate limit the provider has no reading of is a burst when
 * the runtime's own classifier calls it genuine and a passing throttle when it does not, and any other refusal is no
 * limit at all. The resting mark and the walk never learn a provider's wire.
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
  /** The provider's passing throttle, not the account's usage: nothing rests, and it clears by itself. */
  | { kind: "throttle" }
  /** Not a rate limit at all: an auth or billing refusal, anything the walk already handles. */
  | { kind: "none" };

/** No usage window is longer than a month: a reset stated further off than this is a misread, and is not believed. */
const MAX_STATED_RESET_AHEAD_MS = 32 * 24 * 60 * 60 * 1000;

export type Refusal = {
  status: number;
  headers: Headers;
  body: string;
  /** Pre-response transport failure on a router connection; skips sibling router accounts without cooling them. */
  routerUnreachable?: true;
  /** The origin the refused request went to (the router's, for a router account), for the failure log line. */
  destination?: string;
  /** The account it went out on, set by the account walk (`protocol-proxy-account-attempts.ts`). */
  profileId?: string;
};

/**
 * Whether the provider itself reads `refusal` as a limit on the account (any of its `readAccountLimit` answers), with
 * none of the generic reading added. For a failure that is not a refusal on its face, such as a stream that failed
 * before its first output: only the provider's own word makes it one.
 */
export function providerReadsLimit(params: {
  provider: string;
  refusal: Refusal;
  cfg?: PlayerOneConfig;
  now: number;
}): boolean {
  const { provider, refusal, now } = params;
  try {
    const read = readProviderAccountLimitWithPlugin({
      provider,
      config: params.cfg,
      context: { provider, status: refusal.status, headers: refusal.headers, body: refusal.body, now },
    });
    // A key to ask about again is not a limit.
    return read !== undefined && read !== null && read.kind !== "recheck";
  } catch (error) {
    log.warn(`evt=harness-pool-limit-reader-failed provider=${provider} error=${String(error)}`);
    return false;
  }
}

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
  if (
    stated?.kind === "account" &&
    Number.isFinite(stated.until) &&
    stated.until > now &&
    stated.until <= now + MAX_STATED_RESET_AHEAD_MS
  ) {
    return { kind: "account", until: stated.until, reason: stated.reason };
  }
  if (stated?.kind === "model") {
    return { kind: "model" };
  }
  if (stated?.kind === "throttle") {
    return { kind: "throttle" };
  }
  // A key to ask about again is no limit here: the walk handles the refusal as it always has.
  if (stated?.kind === "recheck") {
    return { kind: "none" };
  }
  if (stated) {
    return { kind: "burst" };
  }
  const reason = classifyFailoverReasonFromHttpStatus(refusal.status, refusal.body);
  if (reason !== "rate_limit") {
    return { kind: "none" };
  }
  return isCooldownWorthyRateLimitClassification(reason, refusal.body) ? { kind: "burst" } : { kind: "throttle" };
}
