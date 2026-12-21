import { pruneModelCooldowns } from "./model-cooldowns.js";
import type { ProfileUsageStats } from "./types.js";

/**
 * The one account's latest active hold, as the cooldowns list and the agent
 * tools (whoami, providers_info, providers action=list) say it. A hold is any of
 * `usageCooldownUntil`, `cooldownUntil`, `disabledUntil` or a per-model cooldown
 * still running at `now`. An account-wide hold wins the scope and the reason; a
 * later per-model hold only moves `until` out. With no account-wide hold, the
 * latest per-model hold names the models. Reads only: it changes nothing.
 */
export type LatestAccountHold = {
  until: number;
  reason: string;
  scope: "account" | "model";
  /** Present when `scope === "model"`: the model IDs currently cooled on the account. */
  models?: string[];
};

export function resolveLatestAccountHold(
  stats: ProfileUsageStats | undefined,
  now: number,
): LatestAccountHold | undefined {
  if (!stats) {
    return undefined;
  }
  let latestAccount: { until: number; reason: string } | undefined;
  const considerAccountHold = (until: number | undefined, reason: string) => {
    if (typeof until === "number" && Number.isFinite(until) && until > now) {
      if (!latestAccount || until > latestAccount.until) {
        latestAccount = { until, reason };
      }
    }
  };
  considerAccountHold(stats.usageCooldownUntil, stats.usageCooldownReason ?? "rate-limit");
  considerAccountHold(stats.cooldownUntil, "rate-limit");
  considerAccountHold(stats.disabledUntil, stats.disabledReason ?? "disabled");

  const activeModels = pruneModelCooldowns(stats.modelCooldowns, now);
  let latestModel: { until: number; reason: string; models: string[] } | undefined;
  if (activeModels) {
    const models = Object.keys(activeModels).toSorted();
    for (const modelId of models) {
      const entry = activeModels[modelId];
      if (!latestModel || entry.until > latestModel.until) {
        latestModel = { until: entry.until, reason: entry.reason, models };
      }
    }
  }

  if (latestAccount) {
    return {
      until: latestModel && latestModel.until > latestAccount.until ? latestModel.until : latestAccount.until,
      reason: latestAccount.reason,
      scope: "account",
    };
  }
  if (latestModel && latestModel.models.length > 0) {
    return {
      until: latestModel.until,
      reason: latestModel.reason,
      scope: "model",
      models: latestModel.models,
    };
  }
  return undefined;
}
