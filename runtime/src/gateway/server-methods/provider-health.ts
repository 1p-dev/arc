import { authProfileDisplayName, storedAccountIdentityForProfile } from "../../agents/auth-profiles/accounts.js";
import { refreshProviderOAuthProfile } from "../../agents/auth-profiles/provider-refresh.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore, ProfileUsageStats } from "../../agents/auth-profiles/types.js";
import { resolveProfilesUnavailableReason } from "../../agents/auth-profiles/usage.js";
import { normalizeProviderIdForAuth, parseModelRef } from "../../agents/model-selection.js";
import { MIN_PROVIDER_PROBE_OUTPUT_TOKENS, probeProviderAccount } from "../../agents/providers/account-probe.js";
import { presentProviderIssue } from "../../agents/providers/provider-issue.js";
import { isProviderStatedUsageWindowReason } from "../../canon/availability.js";
import { describeOAuthRefreshFailure } from "../../canon/oauth-refresh-codes.js";
import { describeProviderAccount } from "../../canon/provider-account-subject.js";
import { loadConfig } from "../../config/config.js";
import { listFaults, type FaultRecord } from "../../faults/injection-store.js";
import { redactSensitiveText } from "../../logging/redact.js";
import type { ProviderIssue } from "../../shared/provider-issue.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

export type ProviderAccountIssue = ProviderIssue & {
  profileId: string;
  provider: string;
  label: string;
  /**
   * The account named the way every operator notice must name it: the
   * provider's consumer label and the account's own label, "xAI (FRANK)".
   *
   * `label` alone is the ACCOUNT half, and a surface that shows only that told
   * the operator "default" could no longer log in (2026-09-15) -- true, and
   * useless, because nothing on the row said xAI. Composed runtime-side so the
   * UI cannot re-derive it differently; the canon owns the rule.
   */
  accountSubject: string;
  /**
   * Why the sign-in died, in consumer words ("its sign-in expired"), when the
   * refresh failure carried a code. A sentence fragment: callers compose it
   * after their own subject. Never a raw code and never a provider error
   * string.
   */
  refreshReason?: string;
  credentialType: "api_key" | "token" | "oauth";
  source: "disabled" | "cooldown" | "usage_cooldown" | "oauth_refresh" | "fault_injection";
  until?: number;
  /**
   * Whose figure `until` is.
   *
   * Two sources can hold a reset time for the same account and give different
   * answers, and until now nothing on the row said which was whose: the
   * 0.3.244 shakedown read `until 2026-09-27T06:00Z` here for openai-codex
   * while the Codex harness's own refusal said "try again at Sep 24th, 2026
   * 5:00 AM", and had no way to tell an authoritative window from a floor we
   * had invented (abnormality 17).
   *
   * `provider` means the provider itself stated this time: a maxed
   * account-wide usage window's own reset, read from the provider's usage
   * meter, with `stateReason` naming the window ("weekly-limit", "5h-limit").
   * `derived` means a floor this runtime worked out, and `source` with
   * `stateReason` names which one -- the flat hour after a burst of genuine
   * rate-limits ("rate-limit-burst"), the transient failover backoff, an
   * account disable, or an injected fault's expiry.
   *
   * Composed runtime-side from the canon's own predicate, for the same reason
   * `accountSubject` is: a client that re-derived it from `stateReason` would
   * be keeping a second copy of a rule that already has one home.
   */
  untilSource?: "provider" | "derived";
  stateReason?: string;
  lastFailureAt?: number;
};

/** An active fault as the health surface shows it: the full record minus the
 * requester (that detail stays on the ADMIN faults.list surface). */
export type ProviderHealthFault = Omit<FaultRecord, "requestedBy">;

function toHealthFault(record: FaultRecord): ProviderHealthFault {
  const { requestedBy: _requestedBy, ...rest } = record;
  return rest;
}

/**
 * How this account is named on every surface that reads a health issue.
 *
 * Precedence is the canon's: the operator's own account name, then the sign-in
 * email, then the profile id's tail. The email rung is why this reads the
 * accounts map rather than the credential alone -- an operator who never named
 * an account still recognises the address they signed in with.
 */
function describeAccount(store: AuthProfileStore, profileId: string, provider: string) {
  const credential = store.profiles[profileId]; // secret-scan-ok -- metadata only
  const email = storedAccountIdentityForProfile(store, profileId)?.email;
  const accountName = authProfileDisplayName(credential);
  return describeProviderAccount({
    provider,
    profileId,
    ...(accountName ? { accountName } : {}),
    ...(email ? { email } : {}),
  });
}

function isActive(until: number | undefined, now: number): until is number {
  return typeof until === "number" && Number.isFinite(until) && until > now;
}

function resolveActiveState(params: {
  store: AuthProfileStore;
  profileId: string;
  stats: ProfileUsageStats;
  now: number;
}): Pick<ProviderAccountIssue, "reason" | "source" | "until" | "untilSource" | "stateReason" | "lastFailureAt"> | null {
  const { stats, now } = params;
  const credential = params.store.profiles[params.profileId]; // secret-scan-ok -- shape only
  const refreshFailure = stats.oauthRefreshFailure;
  // A failed refresh cannot invalidate access which is still live. Once that
  // access expires, a terminal rejection or durable in-flight checkpoint
  // requires reconnect: there is no cross-process proof that an in-flight
  // owner survived, while a live owner clears the checkpoint when it commits.
  // Project this generic profile state even when the provider has no usage
  // reader of its own.
  if (
    credential?.type === "oauth" &&
    Number.isFinite(credential.expires) &&
    credential.expires <= now &&
    (refreshFailure?.kind === "terminal" || refreshFailure?.kind === "in_flight")
  ) {
    return {
      reason: "auth_permanent",
      source: "oauth_refresh",
      stateReason: refreshFailure.kind,
      lastFailureAt: refreshFailure.failedAt,
    };
  }
  if (isActive(stats.disabledUntil, now)) {
    return {
      reason: stats.disabledReason ?? "unknown",
      source: "disabled",
      until: stats.disabledUntil,
      untilSource: "derived",
      stateReason: stats.disabledReason,
    };
  }
  if (isActive(stats.usageCooldownUntil, now)) {
    return {
      reason: "rate_limit",
      source: "usage_cooldown",
      until: stats.usageCooldownUntil,
      // The one place that tells a window the provider stated from a floor we
      // inferred; the canon owns the rule and both sides read it there.
      untilSource: isProviderStatedUsageWindowReason(stats.usageCooldownReason) ? "provider" : "derived",
      stateReason: stats.usageCooldownReason,
    };
  }
  if (isActive(stats.cooldownUntil, now)) {
    return {
      reason:
        resolveProfilesUnavailableReason({
          store: params.store,
          profileIds: [params.profileId],
          now,
        }) ?? "unknown",
      source: "cooldown",
      until: stats.cooldownUntil,
      untilSource: "derived",
    };
  }
  return null;
}

/**
 * Pure projection of router-owned account state for RPC and unit tests.
 *
 * Active injection faults (W5 drill tooling) ride the same issue pipeline so
 * every UI derivation shows attention without new plumbing: an account-level
 * fault becomes an issue with source "fault_injection", and every active fault
 * appears in the top-level `faults` array so a running drill is loud on the
 * health surface (operator ruling; the transcript stays undistinguished, the
 * health surface does not).
 */
export function buildProviderHealthSnapshot(
  store: AuthProfileStore,
  now: number = Date.now(),
  faults: FaultRecord[] = [],
): { updatedAt: number; issues: ProviderAccountIssue[]; faults: ProviderHealthFault[] } {
  const issues: ProviderAccountIssue[] = [];
  for (const fault of faults) {
    if (fault.entity.kind !== "account" || fault.expiresAt <= now) {
      continue;
    }
    const profileId = fault.entity.profileId;
    const credential = store.profiles[profileId]; // secret-scan-ok -- shape only
    if (!credential) {
      // A fault on an unknown row still shows in `faults`; there is no
      // account row to attach an issue to.
      continue;
    }
    const presentation = presentProviderIssue({
      provider: credential.provider,
      reason: fault.reasonVerdict ?? "unknown",
      credentialType: credential.type,
      activeAccountState: true,
    });
    const described = describeAccount(store, profileId, credential.provider);
    issues.push({
      ...presentation,
      profileId,
      provider: credential.provider,
      label: described.account ?? described.provider,
      accountSubject: described.subject,
      credentialType: credential.type,
      source: "fault_injection",
      until: fault.expiresAt,
      untilSource: "derived",
      stateReason: `injected:${fault.state}`,
    });
  }
  for (const [profileId, stats] of Object.entries(store.usageStats ?? {})) {
    const credential = store.profiles[profileId]; // secret-scan-ok -- metadata only; no credential value is returned
    if (!credential || !stats) {
      continue;
    }
    const active = resolveActiveState({ store, profileId, stats, now });
    if (!active) {
      continue;
    }
    const presentation = presentProviderIssue({
      provider: credential.provider,
      reason: active.reason,
      credentialType: credential.type,
      activeAccountState: true,
    });
    const described = describeAccount(store, profileId, credential.provider);
    const refreshCode = active.source === "oauth_refresh" ? stats.oauthRefreshFailure?.code : undefined;
    issues.push({
      ...presentation,
      profileId,
      provider: credential.provider,
      label: described.account ?? described.provider,
      accountSubject: described.subject,
      // Same posture as the transcript card: this source is reached only from a
      // terminal or in-flight refresh failure, so an absent code means the
      // provider refused it, not that nothing is known.
      ...(active.source === "oauth_refresh"
        ? { refreshReason: describeOAuthRefreshFailure(refreshCode, "refused") }
        : {}),
      credentialType: credential.type,
      source: active.source,
      ...(typeof active.until === "number" ? { until: active.until, untilSource: active.untilSource } : {}),
      ...(active.stateReason ? { stateReason: active.stateReason } : {}),
      ...(typeof active.lastFailureAt === "number"
        ? { lastFailureAt: active.lastFailureAt }
        : typeof stats.lastFailureAt === "number"
          ? { lastFailureAt: stats.lastFailureAt }
          : {}),
    });
  }
  issues.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === "error" ? -1 : 1;
    }
    return (a.until ?? Number.MAX_SAFE_INTEGER) - (b.until ?? Number.MAX_SAFE_INTEGER);
  });
  return {
    updatedAt: now,
    issues,
    faults: faults.filter((fault) => fault.expiresAt > now).map(toHealthFault),
  };
}

function requiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Credential-compatible provider family used only to validate manual probes. */
function probeProviderFamily(provider: string): string {
  const normalised = normalizeProviderIdForAuth(provider);
  // Google AI Studio is exposed under both ids and uses the same credential.
  // Vertex remains separate and must never pass this check.
  return normalised === "google" || normalised === "gemini" ? "google-ai-studio" : normalised;
}

export const providerHealthHandlers: GatewayRequestHandlers = {
  "providers.health": async ({ respond }) => {
    respond(true, buildProviderHealthSnapshot(loadAuthProfileStoreForRuntime(), Date.now(), listFaults()), undefined);
  },

  "providers.probe": async ({ params, respond }) => {
    const provider = requiredString(params.provider);
    const modelRef = requiredString(params.model);
    const profileId = requiredString(params.profileId) || undefined;
    if (!provider || !modelRef) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "providers.probe needs provider and model"));
      return;
    }
    const parsedModel = parseModelRef(modelRef, provider);
    if (!parsedModel || probeProviderFamily(parsedModel.provider) !== probeProviderFamily(provider)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.probe model must belong to provider"),
      );
      return;
    }

    const store = loadAuthProfileStoreForRuntime();
    const credential = profileId ? store.profiles[profileId] : undefined;
    if (profileId && (!credential || probeProviderFamily(credential.provider) !== probeProviderFamily(provider))) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.probe profile does not belong to provider"),
      );
      return;
    }

    // Operator ruling (#480): an interactive Test always skips "retry after".
    // When the stored credential cannot serve as-is, force one real exchange
    // first through the manual path -- it resets transient backoff, and a dead
    // token reaches its terminal classification (and the reconnect card) in
    // one click instead of hiding behind a deferred retry.
    if (
      profileId &&
      credential?.type === "oauth" &&
      typeof credential.expires === "number" &&
      credential.expires <= Date.now()
    ) {
      try {
        await refreshProviderOAuthProfile({
          profileId,
          provider: parsedModel.provider,
          source: "manual_refresh",
          force: true,
        });
      } catch {
        // The probe itself reports the resulting state.
      }
    }

    try {
      const result = await probeProviderAccount({
        config: loadConfig(),
        provider: parsedModel.provider,
        model: parsedModel.model,
        profileId,
        // Manual Test is interactive: a hanging provider should answer
        // "timeout" in seconds, not pin "Testing…" for a minute (#500). The
        // CLI sweep keeps its own tighter budget.
        timeoutMs: 15_000,
        maxTokens: MIN_PROVIDER_PROBE_OUTPUT_TOKENS, // secret-scan-ok -- numeric output budget
      });
      const issue =
        result.status === "ok"
          ? undefined
          : presentProviderIssue({
              provider,
              reason: result.reason ?? "unknown",
              credentialType: credential?.type,
              detail: result.error,
            });
      respond(true, { result: { ...result, ...(issue ? { issue } : {}) } }, undefined);
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          redactSensitiveText(error instanceof Error ? error.message : String(error), {
            mode: "tools",
          }),
        ),
      );
    }
  },
};
