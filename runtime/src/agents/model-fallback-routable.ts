/**
 * What the fallback walk does with rows that are kept out of automatic use
 * (routable model lists plan, phase 1; the rule is canon/model-routability.ts,
 * asked through routing/chat-row-routability.ts).
 *
 * Two jobs, both pure over facts already in hand:
 *
 *   - `passOverNotRoutableFallbacks`: a failover target is an automatic choice,
 *     so a candidate the rule keeps out (its account kept out of chat and the
 *     model not allowed, or the model blocked) leaves the walk. The model asked
 *     for is a choice on purpose and always stays, wherever the subscription
 *     step put it.
 *   - `resolveKeysThatCouldServe`: when the walk ends with a limit, the keys it
 *     was not allowed to use that could answer now, so the card can name them
 *     and offer the two ways on.
 */

import { authProfileDisplayName } from "../canon/account-name.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import type { TraceStep } from "../canon/displacement.js";
import { rowDropReason } from "../canon/model-routability.js";
import { accountNamingKind, describeProviderAccount } from "../canon/provider-account-subject.js";
import { curatedBareModelCandidates } from "../catalog/curated-models.js";
import { accountKindForCredential } from "./account-plan-predicate.js";
import { type StoredProfileBill, storedProfileBill } from "./auth-profiles/may-bill.js";
import { resolveProviderAccountRoutability } from "./auth-profiles/routability.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage.js";
import { isVirtualAccountCredential } from "./auth-profiles/virtual-account-fields.js";
import type { FallbackAttempt, ModelCandidate } from "./model-fallback.types.js";
import { modelKey } from "./model-key.js";
import { normalizeProviderId } from "./provider-id.js";
import type { ChatRowJudge } from "./routing/chat-row-routability.js";

export function passOverNotRoutableFallbacks(params: {
  candidates: readonly ModelCandidate[];
  /** The one rule for a chat row, read once for this walk. */
  judge: ChatRowJudge;
  /**
   * The model asked for, a choice on purpose: it stays wherever it sits. Absent:
   * the first candidate, which is the model asked for unless the subscription
   * step put a subscription ahead of it.
   */
  requested?: ModelCandidate;
}): { candidates: ModelCandidate[]; passedOver: TraceStep[]; passedOverCandidates: ModelCandidate[] } {
  const first = params.requested ?? params.candidates[0];
  const requestedKey = first ? modelKey(first.provider, first.model) : undefined;
  const candidates: ModelCandidate[] = [];
  const passedOver: TraceStep[] = [];
  const passedOverCandidates: ModelCandidate[] = [];
  for (const candidate of params.candidates) {
    const key = modelKey(candidate.provider, candidate.model);
    if (key !== requestedKey) {
      if (candidate.allowedProfileIds && candidate.allowedProfileIds.length > 0) {
        const routableProfiles: string[] = [];
        let firstNonRoutable: ReturnType<ChatRowJudge> | undefined;
        for (const profileId of candidate.allowedProfileIds) {
          const verdict = params.judge({ provider: candidate.provider, model: candidate.model, profileId });
          if (verdict.routable) {
            routableProfiles.push(profileId);
          } else {
            firstNonRoutable ??= verdict;
          }
        }
        if (routableProfiles.length === 0 && firstNonRoutable && !firstNonRoutable.routable) {
          passedOver.push({
            ref: `${candidate.provider}/${candidate.model}`,
            outcome: "skipped",
            reason: rowDropReason(firstNonRoutable),
            ...(firstNonRoutable.level === "account" && firstNonRoutable.needsOk ? { needsOk: true as const } : {}),
          });
          passedOverCandidates.push(candidate);
          continue;
        }
        candidates.push(
          routableProfiles.length === candidate.allowedProfileIds.length
            ? candidate
            : { ...candidate, allowedProfileIds: routableProfiles },
        );
        continue;
      }
      // The one rule for a row, the router's too: allowed, then the account, then blocked.
      const verdict = params.judge(candidate);
      if (!verdict.routable) {
        passedOver.push({
          ref: `${candidate.provider}/${candidate.model}`,
          outcome: "skipped",
          reason: rowDropReason(verdict),
          // A row the operator allowed on an account never allowed for chat: the trace says it needs their OK.
          ...(verdict.level === "account" && verdict.needsOk ? { needsOk: true as const } : {}),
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
  /** What a use of that model adds to a bill. Left out, it bills. */
  bill?: StoredProfileBill;
};

/**
 * Keys that could answer now but were kept out: an eligible account of an
 * attempted provider (or of another provider that serves the same model) that
 * is not routable, is not switched off, and is not itself cooling. A plan's
 * account the operator keeps out is named too, with what is known of its bill.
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
        const viaLabel = isVirtualAccountCredential(credential) ? credential.via.label : undefined;
        const accountKind = credential
          ? accountNamingKind(accountKindForCredential(credential.provider, credential), credential)
          : "api";
        const { subject } = describeProviderAccount({
          provider: credential?.provider ?? provider,
          profileId,
          accountName: authProfileDisplayName(credential),
          accountKind,
          ...(viaLabel ? { viaLabel } : {}),
        });
        found.set(profileId, {
          provider,
          profileId,
          subject,
          ref: `${provider}/${attempt.model}`,
          bill: storedProfileBill(store, profileId, attempt.model, provider),
        });
      }
    }
  }
  return [...found.values()];
}
