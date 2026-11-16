import { loadConfig } from "../../../config/config.js";
import { safeFailureMessage } from "../../../logging/safe-failure-message.js";
import { refreshProviderOAuthProfile } from "../../auth-profiles/provider-refresh.js";
import type { AuthProfileCredential } from "../../auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../../model-selection.js";
import { MIN_PROVIDER_PROBE_OUTPUT_TOKENS, probeProviderAccount } from "../account-probe.js";
import { presentProviderIssue } from "../provider-issue.js";
import type { ChatTestAnswer } from "./run.js";

/**
 * The chat test of one account: one tool-free completion on one chat model,
 * pinned to the account (account-probe.ts). Shared by `providers.probe` and
 * `providers.testAccount`, so the two say the same thing about the same
 * account.
 */

/** The provider family an account and a model must share to be tested together. */
export function accountProviderFamily(provider: string): string {
  const normalised = normalizeProviderIdForAuth(provider);
  // Google AI Studio is exposed under both ids and uses the same credential.
  // Vertex remains separate and must never pass this check.
  return normalised === "google" || normalised === "gemini" ? "google-ai-studio" : normalised;
}

/** The secrets a stored credential holds in the clear, to strike out of what the provider answered. */
function credentialSecrets(stored?: AuthProfileCredential): string[] {
  const values =
    stored?.type === "api_key"
      ? [stored.key]
      : stored?.type === "token"
        ? [stored.token]
        : stored?.type === "oauth"
          ? [stored.access, stored.refresh]
          : [];
  return values.filter((value): value is string => typeof value === "string" && value.length >= 8);
}

export async function testChatAccount(params: {
  /** The provider as the caller names it, for the failure's wording. */
  provider: string;
  /** The model's own provider id and id, as the catalogue spells them. */
  modelProvider: string;
  model: string;
  profileId?: string;
  credential?: AuthProfileCredential;
}): Promise<ChatTestAnswer> {
  // Operator ruling (#480): an interactive Test always skips "retry after".
  // When the stored credential cannot serve as-is, force one real exchange
  // first through the manual path -- it resets transient backoff, and a dead
  // token reaches its terminal classification (and the reconnect card) in
  // one click instead of hiding behind a deferred retry.
  const credential = params.credential; // secret-scan-ok: the stored credential record, no literal
  if (
    params.profileId &&
    credential?.type === "oauth" &&
    typeof credential.expires === "number" &&
    credential.expires <= Date.now()
  ) {
    try {
      await refreshProviderOAuthProfile({
        profileId: params.profileId,
        provider: params.modelProvider,
        source: "manual_refresh",
        force: true,
      });
    } catch {
      // The probe itself reports the resulting state.
    }
  }

  const result = await probeProviderAccount({
    config: loadConfig(),
    provider: params.modelProvider,
    model: params.model,
    profileId: params.profileId,
    // Manual Test is interactive: a hanging provider should answer
    // "timeout" in seconds, not pin "Testing…" for a minute (#500). The
    // CLI sweep keeps its own tighter budget.
    timeoutMs: 15_000,
    maxTokens: MIN_PROVIDER_PROBE_OUTPUT_TOKENS, // secret-scan-ok -- numeric output budget
  });
  if (result.status === "ok") {
    return result;
  }
  // The answer goes to a browser: the account's own secrets are struck out of the provider's words, and every URL
  // loses its query, beyond the pattern redaction the probe already applied.
  const keys = credentialSecrets(credential);
  const error = result.error === undefined ? undefined : safeFailureMessage(result.error, { keys });
  const issue = presentProviderIssue({
    provider: params.provider,
    reason: result.reason ?? "unknown",
    credentialType: credential?.type,
    detail: error,
  });
  return {
    ...result,
    ...(error === undefined ? {} : { error }),
    issue: { ...issue, ...(issue.detail ? { detail: safeFailureMessage(issue.detail, { keys }) } : {}) },
  };
}
