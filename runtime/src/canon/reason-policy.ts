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
 * private-repo/1p/plans/single-source-of-truth/details/auth-map-classification-cooldowns-refresh.md
 * section 1.1.
 *
 * Background: private-repo/1p/plans/single-source-of-truth/PLAN.md (fact 2).
 */

/** Canonical router verdict for a provider failure. Owned here; the
 * pi-embedded-helpers module re-exports it for its existing consumers. */
export type FailoverReason =
  | "auth"
  | "auth_permanent"
  /** THE VENDOR suspended this account (Google's 403 `TOS_VIOLATION` on an
   * Antigravity sign-in, 6 Dec 2026). The sign-in works; the vendor refuses the
   * service until the owner wins an appeal. Routing treats it exactly as
   * `auth_permanent` (rotate, bench, skip the provider for the walk); it is a
   * reason of its own so no surface tells the operator to reconnect. */
  | "suspended"
  | "format"
  | "rate_limit"
  | "overloaded"
  | "billing"
  | "timeout"
  | "model_not_found"
  /** THIS ACCOUNT's plan does not carry this model, though the model exists
   * and the credential is fine (#732). A ChatGPT subscription says so by name:
   * "The '<model>' model is not supported when using Codex with a ChatGPT
   * account." Support is plan-gated and rolled out per account, so the verdict
   * is true of one account and says nothing about the next: the walk owes the
   * tenant's other accounts of the same provider a try before it leaves the
   * model, and owes none of them a bench. Distinct from `model_not_found`,
   * which is a MODEL property (the id resolves nowhere) and therefore leaves
   * the provider at once -- ruling 27's third exception. */
  | "model_unavailable_on_account"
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
  /** THIS INSTANCE is misconfigured, or its local environment cannot do what
   * the config asks (#717). The error positively says so -- it carries the
   * `INVALID_CONFIG` code -- rather than merely failing to match a provider
   * pattern, which is what keeps this apart from `unknown`. No provider was
   * asked anything, so no provider, model or account is at fault and none can
   * help: the walk stops at the first candidate and the operator reads the
   * real message. A sandbox whose backend defaulted to `docker` on a pod with
   * no Docker raised this inside EVERY model attempt in 105-190 ms, and the
   * walk read seven of them as a provider outage and paused the accounts
   * (tenant 4d5e6f71, #715). */
  | "invalid_config"
  /** A fault in Arc's own code (a full call stack, or a mistake in code before any request went out:
   * `pi-embedded-runner/run/own-fault.ts`). Every model and account would meet the same fault, so none is blamed. */
  | "own_fault"
  | "unknown";

/** The subset recordable on an auth profile's usage stats: everything except
 * context_too_small, which is a pre-flight sizing verdict, not a provider
 * failure. (no_usable_account is a provider-level verdict over the accounts;
 * it is never WRITTEN to a profile, but stays in this type so the resolver
 * that aggregates accounts can return it.) Owned here; auth-profiles/types.ts
 * re-exports it. */
export type AuthProfileFailureReason = Exclude<
  FailoverReason,
  "context_too_small" | "gateway_restarting" | "invalid_config" | "own_fault" | "model_unavailable_on_account"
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
  /** Nothing further down the chain can serve either, so the walk stops at
   * this candidate instead of manufacturing "All models failed (N)" for a
   * condition that is not about models at all. Reserved for reasons that are
   * about THIS INSTANCE -- a drain, a broken local configuration -- never for
   * a provider verdict, however unrecognised: an unreadable PROVIDER error
   * must still walk the chain, because the next provider may well answer. */
  stopsWalk: boolean;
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
    stopsWalk: false,
  },
  auth_permanent: {
    rotationWorthy: true,
    benchesProfile: true,
    persistentProviderSkip: true,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  // The same row as auth_permanent on purpose: the account cannot serve until
  // a person acts. Only the words differ (appeal, not reconnect).
  suspended: {
    rotationWorthy: true,
    benchesProfile: true,
    persistentProviderSkip: true,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  billing: {
    rotationWorthy: true,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: true,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  rate_limit: {
    rotationWorthy: true,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: true,
    probeConsumesSlot: true,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  overloaded: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: true,
    probeConsumesSlot: true,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  timeout: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  format: {
    rotationWorthy: false,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  model_not_found: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  // One model, one account, no fault. Rotate (a sibling account may well have
  // the model), bench nothing (the credential is fine and the account's other
  // models still work), skip nothing provider-wide, probe nothing (a plan does
  // not change on a timer), and keep walking (the next model may serve). The
  // per-account, per-model skip memo in canon/model-account-refusal.ts is what
  // stops the walk knocking on the same door every turn.
  model_unavailable_on_account: {
    rotationWorthy: true,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  session_expired: {
    rotationWorthy: false,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  context_too_small: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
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
    stopsWalk: true,
  },
  // Nothing here is a provider's, an account's or a model's fault: this
  // instance's own configuration is wrong. Bench nothing, skip nothing, probe
  // nothing, rotate to nothing -- a sibling account runs the same broken
  // config -- and stop the walk so the operator reads the real message instead
  // of a manufactured provider outage (#715).
  invalid_config: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: true,
  },
  // As `invalid_config`: the fault is Arc's, so no model and no account can help.
  own_fault: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: false,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: true,
  },
  no_usable_account: {
    rotationWorthy: false,
    benchesProfile: false,
    persistentProviderSkip: true,
    probeAllowed: false,
    probeConsumesSlot: false,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
  unknown: {
    rotationWorthy: false,
    benchesProfile: true,
    persistentProviderSkip: false,
    probeAllowed: true,
    probeConsumesSlot: true,
    oauthRefreshRescue: false,
    stopsWalk: false,
  },
};

function reasonsWhere(column: keyof ReasonPolicy): ReadonlySet<FailoverReason> {
  return new Set((Object.keys(REASON_POLICY) as FailoverReason[]).filter((reason) => REASON_POLICY[reason][column]));
}

/** Failures that move work to a different account of the same provider. */
export const ROTATE_WORTHY_REASONS: ReadonlySet<FailoverReason> = reasonsWhere("rotationWorthy");

/**
 * Does this failure move the work to a sibling account WITHOUT blaming the one
 * it moves off?
 *
 * The account walk read its rotation decision off the BENCH reason, which was
 * sound only while every rotation-worthy reason also benched. #732 is the one
 * that does not: a plan boundary is nobody's fault, so nothing may be recorded
 * against the account, yet a sibling is exactly where the work belongs. This
 * column pair is the honest way to ask, and it also says which failures may
 * rotate a user's pinned account off its pin without the pin being cooled.
 */
export function rotatesWithoutBenching(reason: FailoverReason | null | undefined): boolean {
  return reason != null && REASON_POLICY[reason].rotationWorthy && !REASON_POLICY[reason].benchesProfile;
}

/** Would recording this reason bench the profile? (Reason level only; the
 * transient-throttle message exception lives in cooldown/failure-signal.ts.) */
export function isBenchableFailureReason(reason: FailoverReason): boolean {
  return REASON_POLICY[reason].benchesProfile;
}

/**
 * Does this failure end the walk at the candidate that raised it?
 *
 * The model-fallback loop asks this instead of hand-coding each terminal
 * condition: `gateway_restarting` was special-cased in the loop for #542, and
 * #715 needed the same shape for a second reason, which is the point at which
 * the fact belongs in the table with the other per-reason answers.
 */
export function doesReasonStopWalk(reason: FailoverReason | null | undefined): boolean {
  return reason != null && REASON_POLICY[reason].stopsWalk;
}

/** The refusal is of the model itself, by the provider or by the account: the account's other models still serve. */
export function isModelRefusalReason(reason: FailoverReason | null | undefined): boolean {
  return reason === "model_not_found" || reason === "model_unavailable_on_account";
}

/** The model-fallback walk's rule: skip the provider's whole model family. */
export function isPersistentProviderAuthReason(reason: FailoverReason | null | undefined): boolean {
  return reason != null && REASON_POLICY[reason].persistentProviderSkip;
}

export function shouldAllowCooldownProbeForReason(reason: FailoverReason | null | undefined): boolean {
  return reason != null && REASON_POLICY[reason].probeAllowed;
}

export function shouldUseTransientCooldownProbeSlot(reason: FailoverReason | null | undefined): boolean {
  return reason != null && REASON_POLICY[reason].probeConsumesSlot;
}

/** May this failure attempt the one-shot oauth refresh rescue (#498)?
 * ELIGIBILITY only — the "is the chain known dead" evidence gates live in
 * canon/availability.ts and the bounded-once/backoff gates in
 * auth-profiles/oauth-refresh-rescue.ts. Surfaces must never key on this. */
export function isOAuthRefreshRescueReason(reason: FailoverReason | null | undefined): boolean {
  return reason != null && REASON_POLICY[reason].oauthRefreshRescue;
}
