/**
 * The availability annotation for the choosing surfaces (operator ruling 23):
 * one joined answer per catalog entry to "can I pick this right now, and if
 * not, why -- at the level the reason actually lives". Consumed by
 * `models.list` (the chat-input model picker) and, through the same shape, the
 * routes view. Sibling of the `routed` annotation and bound by the same four
 * safety properties: additive response field only, fail-open (absent on any
 * store trouble -- the list itself must never break over an annotation),
 * copy-on-write (callers spread it; nothing is stamped into shared catalog
 * objects), and no new side effects.
 *
 * Three arms feed it, each read from its domain-owned store:
 *
 * - MODEL: routing.db unavailable flags (`readUnavailableModels`). The two
 *   write paths never produce each other's value, so the stored reason is
 *   trustworthy: `operator_ignored` is intent, everything else is automatic.
 * - ACCOUNT: the canon availability verdict per profile
 *   (`resolveAccountAvailability`, class-P fault hook included), joined per
 *   provider by canon `aggregateProviderAvailability` -- available while any
 *   account is; otherwise the provider recovers when its first account does.
 * - PROVIDER: the providers.db `enabled` bit. INTERIM ({9a2}'s fact-owner
 *   ruling, D4 window): `enabled=false` is operator intent with intended
 *   provider-wide effect, but the gate is not yet effective for config/auth-
 *   connected providers, so reporting "provider off" as the STATE would call
 *   off a model the router still serves. Until the gate unifies, this arm
 *   contributes only the `providerIntentOff` discrepancy flag -- the defect
 *   made visible -- and `provider_disabled` is never reported as the state.
 *   The flag retires with the D4 fix batch.
 *
 * Precedence is a documented ladder, not code order (the D9 lesson: when two
 * reasons are both true, report the operator's level truthfully):
 *
 * 1. Operator intent beats automatic verdicts at every level.
 * 2. Among operator intents: provider > account > model -- the broadest
 *    deliberate switch is the governing fact ({90d} confirmed; flipping it
 *    re-enables the most). Provider is unreportable this window (above).
 * 3. Among automatic blockers the arms are AND-composed (all must clear
 *    before the model serves), so the most persistent blocker is reported:
 *    the clockless model flag outranks clocked account states. Accounts
 *    within the account arm are OR-composed (any one serving suffices),
 *    which is why the canon join reports the EARLIEST recovery there.
 *
 * Eligibility (which profiles count as live candidates at all) is
 * deliberately not filtered here -- that is the D19 fact with a waiting
 * consumer; when it canonizes, this collector adopts it.
 */

import {
  type AccountAvailability,
  aggregateProviderAvailability,
  resolveAccountAvailability,
} from "../canon/availability.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import { modelKey } from "./model-selection.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "./provider-id.js";
import { readProviders } from "./providers/store.js";
import { readUnavailableModels } from "./routing/store.js";

export type ModelAvailabilityAnnotation = {
  state: "available" | "cooled" | "unavailable";
  /** Present when state is not "available". */
  level?: "model" | "account" | "provider";
  reason?: "model_ignored" | "model_unavailable" | "account_disabled" | "cooled";
  source?: "operator" | "automatic";
  /** Earliest recovery when derivable; absent on operator-permanent and on
   * clockless model flags. Read-side rule everywhere: `until <= now` means
   * NOT blocked, and no event fires at the deadline -- surfaces re-derive. */
  until?: number;
  /** D4-window compromise: the provider's `enabled=false` intent is set but is
   * not the effective gate, so the model may still serve. May accompany ANY
   * state, including "available". Retires when the gate unifies. */
  providerIntentOff?: true;
};

type ModelFlag = {
  reason: "model_ignored" | "model_unavailable";
  source: "operator" | "automatic";
};

export type ModelAvailabilityLookup = (
  provider: string,
  modelId: string,
) => ModelAvailabilityAnnotation | undefined;

/**
 * Snapshot the three arms once and return a pure per-entry lookup. Neither
 * this call nor the lookup ever throws: each arm degrades independently to
 * "nothing known" so one broken store never hides another arm's truth, and a
 * fully degraded collector simply annotates nothing (today's behavior).
 */
export function collectModelAvailabilityAnnotations(params?: {
  agentDir?: string;
  now?: number;
}): ModelAvailabilityLookup {
  const now = params?.now ?? Date.now();

  const modelFlags = new Map<string, ModelFlag>();
  try {
    for (const row of readUnavailableModels()) {
      modelFlags.set(
        row.modelKey,
        row.reason === "operator_ignored"
          ? { reason: "model_ignored", source: "operator" }
          : { reason: "model_unavailable", source: "automatic" },
      );
    }
  } catch {
    // Model arm degraded; the other arms still answer.
  }

  const intentOffProviders = new Set<string>();
  try {
    for (const provider of readProviders()) {
      if (!provider.enabled) {
        intentOffProviders.add(normalizeProviderId(provider.id));
      }
    }
  } catch {
    // Provider arm degraded.
  }

  // Same reader selection uses (`ensureAuthProfileStore`), so the picker and
  // the selector agree about account state even when a runtime snapshot is
  // involved -- and any freshness fix lands in one place.
  let store: AuthProfileStore | null = null;
  try {
    store = ensureAuthProfileStore(params?.agentDir);
  } catch {
    store = null;
  }

  // Per-provider join, memoized: the catalog carries many models per provider
  // and the verdict is identical for all of them. `null` = nothing blocking.
  const accountVerdicts = new Map<string, AccountAvailability | null>();
  const accountArm = (provider: string): AccountAvailability | null => {
    if (!store) {
      return null;
    }
    const providerKey = normalizeProviderIdForAuth(provider);
    const memo = accountVerdicts.get(providerKey);
    if (memo !== undefined) {
      return memo;
    }
    let joined: AccountAvailability | null = null;
    try {
      const verdicts: AccountAvailability[] = [];
      for (const [profileId, credential] of Object.entries(store.profiles)) {
        if (normalizeProviderIdForAuth(credential.provider) !== providerKey) {
          continue;
        }
        verdicts.push(
          resolveAccountAvailability({
            stats: store.usageStats?.[profileId],
            provider: credential.provider,
            profileId,
            operatorDisable: store.operatorDisabled?.[profileId],
            now,
          }),
        );
      }
      if (verdicts.length > 0) {
        const aggregate = aggregateProviderAvailability(verdicts);
        joined = aggregate.state === "available" ? null : aggregate;
      }
    } catch {
      joined = null;
    }
    accountVerdicts.set(providerKey, joined);
    return joined;
  };

  return (provider, modelId) => {
    try {
      const flag = modelFlags.get(modelKey(provider, modelId));
      const account = accountArm(provider);
      const intentOff = intentOffProviders.has(normalizeProviderId(provider));
      const flagPart = intentOff ? { providerIntentOff: true as const } : {};

      // Ladder rung 1+2: operator intent first, higher level first. The
      // account arm reports operator-disabled only when EVERY account is
      // (canon join), which is exactly when the level claim is truthful.
      if (account?.state === "disabled" && account.source === "operator") {
        return {
          state: "unavailable",
          level: "account",
          reason: "account_disabled",
          source: "operator",
          ...(account.until !== undefined ? { until: account.until } : {}),
          ...flagPart,
        };
      }
      if (flag?.source === "operator") {
        return {
          state: "unavailable",
          level: "model",
          reason: "model_ignored",
          source: "operator",
          ...flagPart,
        };
      }

      // Ladder rung 3: automatic blockers, most persistent first -- the
      // clockless model flag outlives any clocked account window.
      if (flag) {
        return {
          state: "unavailable",
          level: "model",
          reason: "model_unavailable",
          source: "automatic",
          ...flagPart,
        };
      }
      if (account?.state === "cooled") {
        return {
          state: "cooled",
          level: "account",
          reason: "cooled",
          source: "automatic",
          until: account.until,
          ...flagPart,
        };
      }
      if (account?.state === "disabled") {
        return {
          state: "unavailable",
          level: "account",
          reason: "account_disabled",
          source: "automatic",
          ...(account.until !== undefined ? { until: account.until } : {}),
          ...flagPart,
        };
      }

      if (intentOff) {
        return { state: "available", providerIntentOff: true };
      }
      return undefined;
    } catch {
      return undefined;
    }
  };
}
