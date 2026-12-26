import { classifyProviderAccountFailure } from "../../cooldown/provider-account-failure.js";
import { FailoverError } from "../../failover-error.js";

/**
 * Why a turn held to one account (`RunEmbeddedPiAgentParams.onlyAccountId`) ends when that account couldn't make the
 * summary the turn needs to go on: the account's own refusal. Undefined for an ordinary turn, and for a summary that
 * failed for another reason than its account.
 */
export function heldAccountSummaryFailure(params: {
  onlyAccountId: string | undefined;
  result: { ok: boolean; compacted: boolean; reason?: string };
  provider: string;
  model: string;
}): FailoverError | undefined {
  const { onlyAccountId, result, provider, model } = params;
  if (!onlyAccountId || result.ok || !result.reason) {
    return undefined;
  }
  const verdict = classifyProviderAccountFailure(new Error(result.reason));
  return verdict.shouldRotate
    ? new FailoverError(verdict.message, {
        reason: verdict.failoverReason ?? "unknown",
        provider,
        model,
        profileId: onlyAccountId,
      })
    : undefined;
}
