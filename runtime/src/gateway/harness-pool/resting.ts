/**
 * Rest an account that reached its limit, so the next request skips it.
 *
 * The mark is the runtime's own (`usageStats[profileId].usageCooldownUntil`): the selector that orders the accounts of
 * a chat turn reads it, so a limit met here also keeps chat, jobs and the other harnesses off the account. Before this
 * the proxy only walked to the next account within one request and wrote nothing, so every following request paid a 429
 * on the same account first.
 *
 * A window the provider stated on the refusal itself is written as stated: that refusal is the account's own word, and
 * a meter read taken a moment later would add a call and decide nothing. A limit with no window goes through the
 * runtime's burst rule, which cools only a sustained run of them.
 */

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { applyProviderCooldownOnFailure } from "../../agents/cooldown/evaluate.js";
import { noteGenuineProviderRateLimitAsync } from "../../agents/cooldown/on-failure.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AccountLimit } from "./limit-signal.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type AccountRest = { until: number; reason?: string };

/**
 * Mark `profileId` resting for a limit it just met; returns the rest now in force, or undefined when none is (a limit on
 * one model, a burst that has not yet cooled the account, nothing to write). Never throws: the caller has a refusal to
 * relay and bookkeeping must not turn it into another failure.
 */
export async function restAccountAtLimit(params: {
  limit: AccountLimit;
  provider: string;
  profileId: string;
  store: AuthProfileStore;
  agentDir?: string;
  cfg?: PlayerOneConfig;
  now: number;
}): Promise<AccountRest | undefined> {
  const { limit, provider, profileId, store, agentDir, cfg, now } = params;
  // An account the store does not hold (the environment ladder's) has nothing to rest.
  if (!store.profiles[profileId]) {
    return undefined;
  }
  try {
    if (limit.kind === "account") {
      await applyProviderCooldownOnFailure(
        { provider, profileId, store, now, cfg, agentDir, stated: { until: limit.until, reason: limit.reason } },
        null,
      );
    } else if (limit.kind === "burst") {
      await noteGenuineProviderRateLimitAsync({ provider, profileId, store, now, cfg, agentDir });
    } else {
      return undefined;
    }
    const stats = store.usageStats?.[profileId];
    const until = stats?.usageCooldownUntil;
    if (typeof until !== "number" || until <= now) {
      return undefined;
    }
    log.info(
      `evt=harness-pool-rest provider=${provider} profile=${profileId} until=${new Date(until).toISOString()} reason=${stats?.usageCooldownReason ?? "-"}`,
    );
    return { until, ...(stats?.usageCooldownReason ? { reason: stats.usageCooldownReason } : {}) };
  } catch (error) {
    log.warn(`evt=harness-pool-rest-failed provider=${provider} profile=${profileId} error=${String(error)}`);
    return undefined;
  }
}
