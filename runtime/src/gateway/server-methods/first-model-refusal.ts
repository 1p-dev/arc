/**
 * A new chat's first message is refused when the model picked with it is one the chat's account pool can't run, so no
 * other model answers, and no other account pays, in its place. The message goes back to its sender with the reason,
 * and nothing of the chat is written.
 *
 * Only a sender a person reads the answer in is refused (`canShowRefusal`). A model that is only unavailable now
 * (cooling down, refused for a while, its provider switched off, the model ignored) is no such case: the turn goes
 * round it and says so.
 */
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { evaluateAvailability } from "../../agents/availability/evaluate.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { resolveAllowedModelRef, resolveDefaultModelForAgent } from "../../agents/model-selection.js";
import { resolveActivePoolForContext } from "../../agents/routing/active-pool.js";
import { keylessProviderServesChat } from "../../agents/routing/router.js";
import { type AvailabilityReasonCode, formatAvailabilityExplanation } from "../../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveModelPoolRefusal, resolvePoolOfSessionRow } from "../../sessions/model-pool-refusal.js";
import { type PickedModelRefusedDetails, pickedModelRefusedDetails } from "../../sessions/picked-model-refused.js";
import { supersedeSessionModelPin } from "../../sessions/superseded-model-pin.js";
import { isChatUiClient } from "../../utils/message-channel.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export type FirstModelRefusal = { message: string; details: PickedModelRefusedDetails };

/** The pool has no account for the model at all, whatever the hour. */
const POOL_CANNOT_RUN: ReadonlySet<AvailabilityReasonCode> = new Set<AvailabilityReasonCode>([
  "not_in_pool",
  "not_connected",
  "model_not_served_by_account",
]);

/** Switched off or ignored by the operator, for every pool: the turn goes round it. */
const OFF_EVERYWHERE: ReadonlySet<AvailabilityReasonCode> = new Set<AvailabilityReasonCode>([
  "disabled_provider",
  "disabled_model_for_kind",
]);

/** The chat page or a phone app on its own connection, where the person who picked the model reads the answer. */
function canShowRefusal(client: GatewayRequestHandlerOptions["client"]): boolean {
  return client?.internal === undefined && isChatUiClient(client?.connect?.client);
}

/** `name` is what the page shows a person, as plain text; `model` is what it tells the pick apart by. */
function refusal(model: string, name: string, why: string): FirstModelRefusal {
  return {
    message: `This chat can't start on ${name}: ${why.trim().replace(/[.\s]+$/u, "")}. Nothing was sent. Pick another model or choose Your routing, then send the message again.`,
    details: pickedModelRefusedDetails(model),
  };
}

/** Asked when a new chat is about to start on Arc (`openHarnessAgentChat`); a harness checks the pick on its own list. */
export function firstModelCheck(params: {
  client: GatewayRequestHandlerOptions["client"];
  cfg: PlayerOneConfig;
  sessionKey: string;
  picks: { model?: string | null; poolId?: string | null } | undefined;
  readEntry: () => SessionEntry | undefined;
  loadGatewayModelCatalog?: () => Promise<ModelCatalogEntry[]>;
}): (() => Promise<FirstModelRefusal | undefined>) | undefined {
  const { cfg, sessionKey, picks, loadGatewayModelCatalog } = params;
  const picked = picks?.model?.trim();
  if (!picked || !loadGatewayModelCatalog || !canShowRefusal(params.client)) {
    return undefined;
  }
  return async () => {
    const agentId = resolveAgentIdFromSessionKey(sessionKey);
    const usual = resolveDefaultModelForAgent({ cfg, agentId });
    const catalog = await loadGatewayModelCatalog();
    const allowed = resolveAllowedModelRef({
      cfg,
      catalog,
      raw: picked,
      defaultProvider: usual?.provider,
      defaultModel: usual?.model,
    });
    if ("error" in allowed) {
      return refusal(picked, picked, allowed.error);
    }
    const profileId = splitTrailingAuthProfile(picked).profile;
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const row: SessionEntry = params.readEntry() ?? { sessionId: "", updatedAt: 0 };
    const entry = picks?.poolId === null ? { ...row, poolId: undefined } : row;
    const pool = picks?.poolId
      ? resolveActivePoolForContext({ resolvedPool: { poolId: picks.poolId, source: "session_explicit" } })
      : resolvePoolOfSessionRow({ entry, sessionKey, agentId });
    const { provider, model } = allowed.ref;
    const nameOf = (ref: { provider: string; model: string }) =>
      catalog.find((entry) => entry.provider === ref.provider && entry.id === ref.model)?.name;
    const pickedName = nameOf(allowed.ref) ?? allowed.key;
    const pick = { provider, model, ...(profileId ? { profileId } : {}) };
    if (!resolveModelPoolRefusal({ cfg, entry, sessionKey, store, pool, pick })) {
      return undefined;
    }
    if (pool.pool && keylessProviderServesChat({ cfg, provider, profileId, pool: pool.pool, store })) {
      return undefined;
    }
    // A superseded id is judged as the model it runs as.
    const runsAs: SessionEntry = { sessionId: "", updatedAt: 0, providerOverride: provider, modelOverride: model };
    supersedeSessionModelPin({ entry: runsAs });
    const modelRef = { provider: runsAs.providerOverride ?? provider, model: runsAs.modelOverride ?? model };
    const modelLabel = nameOf(modelRef) ?? modelRef.model;
    // Only the pool's own accounts are asked: what holds back an account outside it says nothing about this pool.
    const members = pool.pool?.accountOrder.filter((id) => !profileId || id === profileId);
    const verdict = evaluateAvailability(
      {
        kind: "chat",
        modelRef,
        ...(members ? { allowedProfileIds: members } : profileId ? { profileId } : {}),
        poolId: pool.poolId,
        caller: "operator",
      },
      // An account that refused the model a while ago may take it again: that alone doesn't refuse the message.
      { store, isModelRefused: () => false, modelLabel },
    );
    if (pool.pool && verdict.accounts.length === 0 && !OFF_EVERYWHERE.has(verdict.reason)) {
      const why = formatAvailabilityExplanation({
        reason: "not_in_pool",
        kind: "chat",
        provider: modelRef.provider,
        modelLabel,
        poolName: pool.pool.name,
      });
      return refusal(allowed.key, pickedName, why);
    }
    return POOL_CANNOT_RUN.has(verdict.reason) ? refusal(allowed.key, pickedName, verdict.explanation) : undefined;
  };
}
