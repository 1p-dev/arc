/**
 * Canon fact 2: the failure-reason vocabulary and its operational policy.
 *
 * One table answers, per reason: does this failure move work to a sibling
 * account, does it bench the failing profile, does it sideline the whole
 * provider, and how does it interact with cooldown probes. Before this table
 * those answers lived as independent literal sets in four files (the rotation
 * whitelist, the bench exclusion list, the model-fallback persistent-skip
 * check, and the probe predicates), and #483/#484 happened in the gaps
 * between them: one file threw an account-specific error labeled with a
 * provider-wide reason, and another file refused to rotate on it.
 *
 * Consumers derive from this table; they do not restate it. Five further
 * partitions of the reason union exist and deliberately stay put for now
 * (terminal-failure aggregation, system-entry mapping, discord presence, UI
 * wording, unavailable-reason priority) -- candidates for future columns, see
 * planning/single-source-of-truth/sections/classification-cooldowns-refresh.md
 * section 1.1.
 *
 * Background: planning/single-source-of-truth/PLAN.md (fact 2).
 */

/** Canonical router verdict for a provider failure. Owned here; the
 * pi-embedded-helpers module re-exports it for its existing consumers. */
export type FailoverReason =
  | "auth"
  | "auth_permanent"
  | "format"
  | "rate_limit"
  | "overloaded"
  | "billing"
  | "timeout"
  | "model_not_found"
  | "session_expired"
  | "context_too_small"
  /** Selection found no usable account for the provider: every account is
   * switched off by the operator, standing-dead, or cooling with no recorded
   * cause (operator's mai card, 2026-08-21: this landed as `unknown`). */
  | "no_usable_account"
  /** THIS INSTANCE is not accepting work: the runtime is draining for a
   * restart (#542). Not a model fault and not an account fault -- no other
   * model and no other account can serve either, so the walk stops here. */
  | "gateway_restarting"
  | "unknown";

/** The subset recordable on an auth profile's usage stats: everything except
 * context_too_small, which is a pre-flight sizing verdict, not a provider
 * failure. (no_usable_account is a provider-level verdict over the accounts;
 * it is never WRITTEN to a profile, but stays in this type so the resolver
 * that aggregates accounts can return it.) Owned here; auth-profiles/types.ts
 * re-exports it. */
export type AuthProfileFailureReason = Exclude<
  FailoverReason,
  "context_too_small" | "gateway_restarting"
>;

export type ReasonPolicy = {
  /** THIS ACCOUNT cannot serve the request -- trying a sibling is worth a
   * round trip. Anything not positively account-specific must surface as
   * itself instead of burning the operator's remaining accounts. */
  rotationWorthy: boolean;
  /** Record the failure on the profile and start its transient backoff.
   * Provider-side signals (overloaded, timeout) must NOT bench a healthy
   * account; a genuine rate limit still needs the message-level transient
   * check in cooldown/failure-signal.ts on top of this column. */
  benchesProfile: boolean;
  /** Skip every model of the provider while the reason stands (the
   * model-fallback walk's persistent-auth rule). */
  persistentProviderSkip: boolean;
  /** A cooled account may be probed for recovery on this reason. */
  probeAllowed: boolean;
  /** A probe on this reason consumes the one-shot transient probe slot
   * (billing probes deliberately do not). */
  probeConsumesSlot: boolean;
  /** On an oauth-type profile, attempt ONE forced refresh and retry the same
   * account BEFORE this failure may bench, rotate, or claim sign-out. Only
   * `auth`: a 401 can mean a stale access token whose refresh chain is alive
   * (the server invalidates early; the stored expiry lies — #498), and the
   * refresh IS the remedy. Permanent/terminal codes stay unrescuable — their
   * evidence already proves the chain dead. */
  oauthRefreshRescue: boolean;
};

export const REASON_POLICY: Readonly<Record<FailoverReason, ReasonPolicy>> = {
  auth: {
    rotationWorthy: true,
    benchesProfile: true,
    persistentProviderSkip: true,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: true,
  },
  auth_permanent: {
    rotationWorthy: true,
    benchesProfile: true,
    persistentProviderSkip: true,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  billing: {
    rotationWorthy: true,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: true,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  rate_limit: {
    rotationWorthy: true,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: true,
    probeConsumesSlot: true,
    oauthRefreshRescue: false,
  },
  overloaded: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: true,
    probeConsumesSlot: true,
    oauthRefreshRescue: false,
  },
  timeout: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  format: {
    rotationWorthy: false,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  model_not_found: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  session_expired: {
    rotationWorthy: false,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  context_too_small: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  // No account of the provider can serve: nothing to rotate to or bench, and
  // the provider's other models are skipped for the rest of the walk (the same
  // rule as auth). Recovery is the operator's (re-enable, reconnect) or time's.
  // Nothing here is the account's fault or the provider's: the instance is
  // restarting. Bench nothing, skip nothing, probe nothing -- and because no
  // other model can serve either, the walk stops rather than burning the chain
  // (which is what produced "All models failed (2)" on a drain, #542).
  gateway_restarting: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  no_usable_account: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: true,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
  },
  unknown: {
    rotationWorthy: false,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: true,
    probeConsumesSlot: true,
    oauthRefreshRescue: false,
  },
};

function reasonsWhere(column: keyof ReasonPolicy): ReadonlySet<FailoverReason> {
  return new Set(
    (Object.keys(REASON_POLICY) as FailoverReason[]).filter(
      (reason) => REASON_POLICY[reason][column],
    ),
  );
}

/** Failures that move work to a different account of the same provider. */
export const ROTATE_WORTHY_REASONS: ReadonlySet<FailoverReason> = reasonsWhere("rotationWorthy");

/** Would recording this reason bench the profile? (Reason level only; the
 * transient-throttle message exception lives in cooldown/failure-signal.ts.) */
export function isBenchableFailureReason(reason: FailoverReason): boolean {
  return REASON_POLICY[reason].benchesProfile;
}

/** The model-fallback walk's rule: skip the provider's whole model family. */
export function isPersistentProviderAuthReason(reason: FailoverReason | null | undefined): boolean {
  return reason != null && REASON_POLICY[reason].persistentProviderSkip;
}

export function shouldAllowCooldownProbeForReason(
  reason: FailoverReason | null | undefined,
): boolean {
  return reason != null && REASON_POLICY[reason].probeAllowed;
}

export function shouldUseTransientCooldownProbeSlot(
  reason: FailoverReason | null | undefined,
): boolean {
  return reason != null && REASON_POLICY[reason].probeConsumesSlot;
}

/** May this failure attempt the one-shot oauth refresh rescue (#498)?
 * ELIGIBILITY only — the "is the chain known dead" evidence gates live in
 * canon/availability.ts and the bounded-once/backoff gates in
 * auth-profiles/oauth-refresh-rescue.ts. Surfaces must never key on this. */
export function isOAuthRefreshRescueReason(reason: FailoverReason | null | undefined): boolean {
  return reason != null && REASON_POLICY[reason].oauthRefreshRescue;
}
