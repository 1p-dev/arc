/**
 * What the fallback walk does with accounts that are kept out of automatic use
 * (routable model lists plan, phase 1; the rule is canon/account-routability.ts).
 *
 * Two jobs, both pure over an auth profile store already in hand:
 *
 *   - `passOverNotRoutableFallbacks`: a failover target is an automatic choice,
 *     so a candidate after the first whose provider has no routable account, or
 *     whose model is in the Not routable list, leaves the walk. The first
 *     candidate is the requested model, a choice on purpose, and always stays.
 *   - `resolveKeysThatCouldServe`: when the walk ends with a limit, the keys it
 *     was not allowed to use that could answer now, so the card can name them
 *     and offer the two ways on.
 */

import { authProfileDisplayName } from "../canon/account-name.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import type { TraceStep } from "../canon/displacement.js";
import { resolveRowRoutability } from "../canon/model-routability.js";
import { describeProviderAccount } from "../canon/provider-account-subject.js";
import { curatedBareModelCandidates } from "../catalog/curated-models.js";
import { providerRoutability, resolveProviderAccountRoutability } from "./auth-profiles/routability.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage.js";
import type { FallbackAttempt, ModelCandidate } from "./model-fallback.types.js";
import { modelKey } from "./model-key.js";
import { normalizeProviderId } from "./provider-id.js";

export function passOverNotRoutableFallbacks(params: {
  candidates: readonly ModelCandidate[];
  store: AuthProfileStore | null;
  /** The operator's Not routable models (canon/model-routability.ts); absent: none. */
  notRoutableModels?: ReadonlySet<string>;
  /** The operator's allowed chat models: automatic although their account is kept out. */
  allowedModels?: ReadonlySet<string>;
  now?: number;
}): { candidates: ModelCandidate[]; passedOver: TraceStep[]; passedOverCandidates: ModelCandidate[] } {
  const { store } = params;
  const notRoutableModels = params.notRoutableModels ?? new Set<string>();
  if ((!store && notRoutableModels.size === 0) || params.candidates.length < 2) {
    return { candidates: [...params.candidates], passedOver: [], passedOverCandidates: [] };
  }
  const candidates: ModelCandidate[] = [];
  const passedOver: TraceStep[] = [];
  const passedOverCandidates: ModelCandidate[] = [];
  for (const [index, candidate] of params.candidates.entries()) {
    if (index > 0) {
      const account = store
        ? providerRoutability({ store, provider: candidate.provider, kind: "chat", now: params.now })
        : { routable: true as const };
      // The one rule for a row, the router's too: account before model.
      const verdict = resolveRowRoutability({
        kind: "chat",
        modelKey: modelKey(candidate.provider, candidate.model),
        ...(account.routable ? {} : { accountReason: account.reason }),
        allowedModels: params.allowedModels,
        blockedModels: notRoutableModels,
      });
      if (!verdict.routable) {
        passedOver.push({
          ref: `${candidate.provider}/${candidate.model}`,
          outcome: "skipped",
          reason: verdict.drop,
        });
        passedOverCandidates.push(candidate);
        continue;
      }
    }
    candidates.push(candidate);
  }
  return { candidates, passedOver, passedOverCandidates };
}

export type KeyThatCouldServe = {
  provider: string;
  profileId: string;
  /** "Anthropic (work)": the provider and the account, as every notice names one. */
  subject: string;
  /** The model the key would serve, as `provider/model`. */
  ref: string;
};

/**
 * Keys that could answer now but were kept out: an eligible account of an
 * attempted provider (or of another provider that serves the same model) that
 * is not routable, is not switched off, and is not itself cooling. Only keys
 * that bill per token are named, since a plan account is never kept out by the
 * default.
 */
export function resolveKeysThatCouldServe(params: {
  store: AuthProfileStore | null;
  attempts: readonly FallbackAttempt[];
  now?: number;
}): KeyThatCouldServe[] {
  const { store } = params;
  if (!store || params.attempts.length === 0) {
    return [];
  }
  const now = params.now ?? Date.now();
  const found = new Map<string, KeyThatCouldServe>();
  const seen = new Set<string>();
  for (const attempt of params.attempts) {
    const providers = [
      attempt.provider,
      ...curatedBareModelCandidates(attempt.model)
        .map((candidate) => candidate.provider)
        .filter((provider) => normalizeProviderId(provider) !== normalizeProviderId(attempt.provider)),
    ];
    for (const provider of providers) {
      const dedupe = `${normalizeProviderId(provider)}/${attempt.model}`;
      if (seen.has(dedupe)) {
        continue;
      }
      seen.add(dedupe);
      const verdicts = resolveProviderAccountRoutability({ store, provider, kind: "chat", now });
      for (const [profileId, verdict] of verdicts) {
        if (verdict.routable || found.has(profileId)) {
          continue;
        }
        if (
          isOperatorDisableActive(store.operatorDisabled?.[profileId], now) ||
          isProfileInCooldown(store, profileId, now)
        ) {
          continue;
        }
        const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
        const { subject } = describeProviderAccount({
          provider: credential?.provider ?? provider,
          profileId,
          accountName: authProfileDisplayName(credential),
          email: credential?.email,
        });
        found.set(profileId, { provider, profileId, subject, ref: `${provider}/${attempt.model}` });
      }
    }
  }
  return [...found.values()];
}
