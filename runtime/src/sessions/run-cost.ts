/**
 * A run's estimated cost, and the cost of a run that handed its turn over.
 *
 * A session's `estimatedCostUsd` grows by each finished run's usage, priced at
 * the model that served it (`auto-reply/reply/session-usage.ts`). A run that
 * hands its turn to another model part-way, through an agent's or operator's
 * mid-turn switch or a mid-turn failover, throws instead of finishing, and its
 * calls were never counted: only the run that ends the turn is persisted. The
 * runner adds those calls here, priced at the model that made them, just
 * before it hands over.
 */

import { hasNonzeroUsage, type NormalizedUsage } from "../agents/usage.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath, updateSessionStoreEntry } from "../config/sessions.js";
import { estimateUsageCost, resolveModelCostConfig } from "../utils/usage-format.js";

function nonNegative(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** What a run's usage cost on the model that served it; undefined with no usage or no price. */
export function estimateSessionRunCostUsd(params: {
  cfg: PlayerOneConfig;
  usage?: NormalizedUsage;
  providerUsed?: string;
  modelUsed?: string;
  accountPlan?: boolean;
}): number | undefined {
  if (!hasNonzeroUsage(params.usage)) {
    return undefined;
  }
  const cost = resolveModelCostConfig({
    provider: params.providerUsed,
    model: params.modelUsed,
    config: params.cfg,
    accountPlan: params.accountPlan,
  });
  return nonNegative(estimateUsageCost({ usage: params.usage, cost }));
}

/**
 * Add a handed-over run's cost to its session. Only the cost: the token
 * snapshot belongs to the run that ends the turn. Never throws; a lost add is
 * a cost estimate short, not a failed turn.
 */
export async function addHandedOverRunCost(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  sessionKey?: string;
  usage?: NormalizedUsage;
  provider: string;
  model: string;
  accountPlan?: boolean;
}): Promise<number | undefined> {
  if (!params.sessionKey) {
    return undefined;
  }
  const add = estimateSessionRunCostUsd({
    cfg: params.cfg,
    usage: params.usage,
    providerUsed: params.provider,
    modelUsed: params.model,
    accountPlan: params.accountPlan,
  });
  if (add === undefined || add === 0) {
    return add;
  }
  try {
    await updateSessionStoreEntry({
      storePath: resolveStorePath(params.cfg.session?.store, { agentId: params.agentId }),
      sessionKey: params.sessionKey,
      update: async (entry) => ({
        estimatedCostUsd: (nonNegative(entry.estimatedCostUsd) ?? 0) + add,
      }),
    });
  } catch {
    return undefined;
  }
  return add;
}
