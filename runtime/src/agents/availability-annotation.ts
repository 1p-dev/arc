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
 * - PROVIDER: the providers.db `enabled` bit, through the canon derivation
 *   (`resolveOperatorDisabledProviderIds`) -- the SAME set route compile and
 *   run-primary admission consult (#488), so "provider off" reported here is
 *   exactly what the router and the gates enforce. Reported as the STATE at
 *   level "provider", source "operator". The former `providerIntentOff`
 *   discrepancy flag (D4 window: intent set, gate not effective) is retired:
 *   the claim is simply true now.
 *
 * Precedence is a documented ladder, not code order (the D9 lesson: when two
 * reasons are both true, report the operator's level truthfully):
 *
 * 1. Operator intent beats automatic verdicts at every level.
 * 2. Among operator intents: provider > account > model -- the broadest
 *    deliberate switch is the governing fact ({90d} confirmed; flipping it
 *    re-enables the most).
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
  isProviderSwitchedOff,
  resolveAccountAvailability,
  resolveOperatorDisabledProviderIds,
} from "../canon/availability.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { credentialExpiryOf } from "./auth-profiles/usage.js";
import { modelKey } from "./model-selection.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "./provider-id.js";
import { readProviders } from "./providers/store.js";
import { readUnavailableModels } from "./routing/store.js";

export type ModelAvailabilityAnnotation = {
  state: "available" | "cooled" | "unavailable";
  /** Present when state is not "available". */
  level?: "model" | "account" | "provider";
  reason?:
    | "model_ignored"
    | "model_unavailable"
    | "account_disabled"
    | "cooled"
    /** The operator switched the provider off (#488) -- intent, provider-wide,
     * enforced at route compile and run-primary admission alike. */
    | "provider_disabled";
  source?: "operator" | "automatic";
  /** Earliest recovery when derivable; absent on operator-permanent and on
   * clockless model flags. Read-side rule everywhere: `until <= now` means
   * NOT blocked, and no event fires at the deadline -- surfaces re-derive. */
  until?: number;
};

type ModelFlag = {
  reason: "model_ignored" | "model_unavailable";
  source: "operator" | "automatic";
};

export type ModelAvailabilityLookup = (provider: string, modelId: string) => ModelAvailabilityAnnotation | undefined;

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

  let disabledProviders: ReadonlySet<string> = new Set();
  try {
    disabledProviders = resolveOperatorDisabledProviderIds(readProviders(), normalizeProviderId);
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
            credentialExpiresAt: credentialExpiryOf(credential),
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

      // Ladder rung 1+2: operator intent first, higher level first. The
      // provider switch is the broadest deliberate act, so it governs; the
      // account arm reports operator-disabled only when EVERY account is
      // (canon join), which is exactly when that level claim is truthful.
      if (isProviderSwitchedOff(provider, disabledProviders, normalizeProviderId)) {
        return {
          state: "unavailable",
          level: "provider",
          reason: "provider_disabled",
          source: "operator",
        };
      }
      if (account?.state === "disabled" && account.source === "operator") {
        return {
          state: "unavailable",
          level: "account",
          reason: "account_disabled",
          source: "operator",
          ...(account.until !== undefined ? { until: account.until } : {}),
        };
      }
      if (flag?.source === "operator") {
        return {
          state: "unavailable",
          level: "model",
          reason: "model_ignored",
          source: "operator",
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
        };
      }
      if (account?.state === "cooled") {
        return {
          state: "cooled",
          level: "account",
          reason: "cooled",
          source: "automatic",
          until: account.until,
        };
      }
      if (account?.state === "disabled") {
        return {
          state: "unavailable",
          level: "account",
          reason: "account_disabled",
          source: "automatic",
          ...(account.until !== undefined ? { until: account.until } : {}),
        };
      }
      return undefined;
    } catch {
      return undefined;
    }
  };
}
