/**
 * Canon fact: account availability (operator ruling 18 — "pay special
 * attention to cooldown").
 *
 * ONE verdict per account answers "can this profile serve right now, and if
 * not, why and until when" — over what today is four independent durable
 * windows (`cooldownUntil`, `disabledUntil`, `usageCooldownUntil`, the
 * transient `oauthRefreshFailure.retryAt`) read through four predicate
 * families plus per-surface re-implementations.
 *
 * DESIGN CONSTRAINTS (PLAN §3.6, all adopted from verified findings):
 * - The verdict is a PURE DERIVATION from durable state at read time. No
 *   write-on-read, ever. The historical half-open counter reset was
 *   in-memory-only and never persisted, so deriving is the existing
 *   behavior made official, and a fault-overlay expiry recomputes truth
 *   instead of restoring a cached verdict.
 * - The operator disable (ruling 19, per ACCOUNT: "set inactive for 2
 *   hours" or permanently) is its own state, never written into the
 *   automatic ladder's `disabledUntil` pair and never stored in the fault
 *   overlay. An explicit reconnect lifts it (ruling 21), through the same
 *   deliberate-upsert seam that lifts removal tombstones — automatic
 *   CLI-sync bootstraps must not.
 *
 * Landing plan: this file is the derivation plus its parity pins against
 * the pre-canon predicates in auth-profiles/usage.ts (the copy is legal
 * because it is pinned); converting usage.ts's read predicates into thin
 * wrappers and wiring the operator-disable store key are the next landing.
 */

import type { OAuthRefreshFailureState, ProfileUsageStats } from "../agents/auth-profiles/types.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Providers whose accounts bypass the transient auth-failure cooldowns
 * (aggregators manage their own upstream pacing). A deliberate USAGE
 * cooldown still applies to them (operator decision B), and so does an
 * operator disable. Owned here; auth-profiles/usage.ts derives its private
 * bypass check from this set.
 */
export const AUTH_COOLDOWN_BYPASS_PROVIDERS: ReadonlySet<string> = new Set(["openrouter", "kilocode"]);

export function isAuthCooldownBypassedProvider(provider: string | undefined): boolean {
  return AUTH_COOLDOWN_BYPASS_PROVIDERS.has(normalizeProviderId(provider ?? ""));
}

/** Durable operator intent: this account is not to be used (ruling 19).
 * `until` absent = permanent, standing until explicitly re-enabled or the
 * account is deliberately reconnected (ruling 21). */
export type OperatorDisable = {
  setAt: number;
  until?: number;
  note?: string;
};

/** Durable AGENT intent: an agent turned this account off ({9a2} ruling,
 * 2026-08-20). Deliberately its OWN arm and its own store key, never the
 * operator's: one shared key would let an agent silently re-enable an account
 * the operator deliberately turned off, and would make the operator-facing
 * copy ("You turned this account off") a lie. `by` is the agent that set it,
 * so every surface can say WHO rather than implying the operator did it. */
export type AgentDisable = {
  setAt: number;
  until?: number;
  note?: string;
  by: string;
};

/** The subset of ProfileUsageStats the derivation reads — Picked from the
 * real store types (type-only, so canon stays a runtime leaf) so the shape
 * cannot drift from what the store actually persists. */
export type AvailabilityStats = Pick<
  ProfileUsageStats,
  "cooldownUntil" | "disabledUntil" | "disabledReason" | "usageCooldownUntil" | "usageCooldownReason"
> & {
  oauthRefreshFailure?: Pick<OAuthRefreshFailureState, "kind" | "retryAt">;
};

export type AccountAvailability =
  | {
      state: "available";
      /** Usable now, with a deadline: the credential the refresh could not
       * renew still works until `until`; only a reconnect keeps it past that. */
      warning?: { kind: "reconnect_before"; until: number };
    }
  | {
      state: "cooled";
      kind: "usage" | "transient" | "refresh";
      until: number;
      /** An `AuthProfileFailureReason` where one is known, otherwise free text. */
      reason?: string;
    }
  | {
      state: "disabled";
      source: "operator" | "agent" | "failure";
      until?: number;
      /** An `AuthProfileFailureReason` where one is known, otherwise free text. */
      reason?: string;
      /** Only on `source: "agent"`: which agent turned it off. */
      by?: string;
    };

function activeWindow(until: number | undefined, now: number): number | null {
  return typeof until === "number" && Number.isFinite(until) && until > 0 && now < until ? until : null;
}

/**
 * The three honest witnesses of oauth refresh-chain state (#498/#499). Every
 * surface and seam that asks "is the chain known dead / mid-exchange / backing
 * off" keys on these — never on a failure REASON, whose presence proves only
 * that one dispatch failed. "Signed out" copy is earned by terminal evidence
 * alone; a bare auth-classified dispatch failure earns none of the three.
 */
export function hasTerminalOAuthRefreshEvidence(
  refresh: AvailabilityStats["oauthRefreshFailure"] | undefined,
): boolean {
  return refresh?.kind === "terminal";
}

/** A refresh exchange is durably in flight; render "refreshing", not a verdict. */
export function hasInFlightOAuthRefresh(refresh: AvailabilityStats["oauthRefreshFailure"] | undefined): boolean {
  return refresh?.kind === "in_flight";
}

/** A transient refresh failure is still inside its retry backoff window. */
export function hasActiveOAuthRefreshBackoff(
  refresh: AvailabilityStats["oauthRefreshFailure"] | undefined,
  now: number,
): boolean {
  return refresh?.kind === "transient" && activeWindow(refresh.retryAt, now) !== null;
}

/** The transient refresh backoff blocks use until retryAt (#483); terminal
 * and in_flight are deliberately NOT windows here — terminal projects
 * auth_permanent through its own suppression path (#480), in_flight
 * resolves within one exchange. */
function activeRefreshWindow(refresh: AvailabilityStats["oauthRefreshFailure"], now: number): number | null {
  if (refresh?.kind !== "transient") {
    return null;
  }
  return activeWindow(refresh.retryAt, now);
}

/**
 * Raw stats-only unusable horizon: the max of every recorded window (expired
 * ones included — the caller compares against now), provider bypass NOT
 * applied — parity twin of usage.ts `resolveProfileUnusableUntil`.
 */
export function resolveUnusableUntil(stats: AvailabilityStats): number | null {
  const values = [stats.cooldownUntil, stats.disabledUntil, stats.usageCooldownUntil]
    .filter((value): value is number => typeof value === "number")
    .filter((value) => Number.isFinite(value) && value > 0);
  const refresh = stats.oauthRefreshFailure;
  if (
    refresh?.kind === "transient" &&
    typeof refresh.retryAt === "number" &&
    Number.isFinite(refresh.retryAt) &&
    refresh.retryAt > 0
  ) {
    values.push(refresh.retryAt);
  }
  return values.length === 0 ? null : Math.max(...values);
}

/**
 * Class P injection seam (W5): consulted between the operator-disable arm and
 * the derived truth, so a durable operator disable ALWAYS outranks an injected
 * fault for the reported verdict (spec §7 coexistence rule 1), while an
 * injected fault outranks derived state. Clearing or expiring a fault simply
 * stops the hook answering — the verdict recomputes from durable state, never
 * restores a cached value (rule 2 is structural here). The injector registers
 * against this slot the way class O registers against attemptProviderDispatch.
 */
export type AvailabilityFaultHook = (input: { provider?: string; profileId?: string }) => AccountAvailability | null;

const availabilityFaultSlot = resolveGlobalSingleton<{ hook: AvailabilityFaultHook | null }>(
  Symbol.for("openclaw.canon.availability-fault-hook.v1"),
  () => ({ hook: null }),
);

export function registerAvailabilityFaultHook(hook: AvailabilityFaultHook | null): void {
  availabilityFaultSlot.hook = hook;
}

/**
 * THE verdict. Pure derivation plus the sanctioned injection port; injectable
 * `now` used for every window; precedence documented top to bottom:
 *
 * 1. operator disable — durable intent outranks everything for the REPORTED
 *    truth (W5 coexistence rule 1: a drill must never make an operator
 *    disable read as something else);
 * 2. agent disable — durable intent too, so it outranks the ephemeral drill
 *    by the same rule, and yields only to the operator ({9a2} ruling
 *    2026-08-20): a drill over an agent-disabled account reports MASKED,
 *    because that account's reality IS the agent disable;
 * 3. an injected class-P fault (W5) — outranks derived state only;
 * 4. deliberate usage cooldown — applies even to bypass providers;
 * 5. aggregator bypass — otherwise available regardless of failure windows;
 * 6. terminal oauth refresh evidence -- a STANDING failure disable, no window
 *    (ruling 27, 2026-08-21): the chain is known dead until the operator
 *    reconnects; the old escalating window lapsed and put a dead account back
 *    into selection, where it was picked first and abandoned the provider
 *    (live, ai.host.example.com). Above the timed window so the verdict never carries
 *    an `until` for a dead chain;
 * 6b. automatic failure disable (billing/auth_permanent ladder, timed);
 * 7. transient failure cooldown;
 * 8. transient refresh backoff (#483).
 */
export function resolveAccountAvailability(params: {
  stats?: AvailabilityStats;
  provider?: string;
  profileId?: string;
  operatorDisable?: OperatorDisable;
  agentDisable?: AgentDisable;
  /** When the credential itself expires, where the store knows it (an OAuth
   * profile's `expires`). Read by the terminal-refresh arm only. */
  credentialExpiresAt?: number;
  now: number;
}): AccountAvailability {
  const { stats, provider, profileId, operatorDisable, agentDisable, credentialExpiresAt, now } = params;
  if (operatorDisable) {
    const until = operatorDisable.until;
    if (until === undefined) {
      return { state: "disabled", source: "operator" };
    }
    const active = activeWindow(until, now);
    if (active !== null) {
      return { state: "disabled", source: "operator", until: active };
    }
    // An expired timed disable is spent; fall through to the derived truth.
  }
  if (agentDisable) {
    const until = agentDisable.until;
    if (until === undefined) {
      return { state: "disabled", source: "agent", by: agentDisable.by };
    }
    const active = activeWindow(until, now);
    if (active !== null) {
      return { state: "disabled", source: "agent", until: active, by: agentDisable.by };
    }
    // Expires the same way the operator arm does: by derivation, never a sweep.
  }
  const injected = availabilityFaultSlot.hook?.({ provider, profileId });
  if (injected) {
    return injected;
  }
  const usage = activeWindow(stats?.usageCooldownUntil, now);
  if (usage !== null) {
    return { state: "cooled", kind: "usage", until: usage, reason: stats?.usageCooldownReason };
  }
  if (isAuthCooldownBypassedProvider(provider)) {
    return { state: "available" };
  }
  if (!stats) {
    return { state: "available" };
  }
  // Ruling 27: terminal refresh evidence is a STANDING failure disable -- it
  // outranks the timed failure window below (which the bench may also have
  // written) so the verdict carries no `until`; only a reconnect (a new
  // credential clears the evidence) lifts it.
  // Amended 2026-09-11 (operator ruling: "warning"): the credential the refresh
  // could not renew still works until it expires. Serve on it, carry the
  // deadline as a warning, and let the standing disable begin at expiry --
  // several accounts were out at once and the one that
  // still had two hours of valid token was being refused with the others.
  let reconnectBefore: number | null = null;
  if (hasTerminalOAuthRefreshEvidence(stats.oauthRefreshFailure)) {
    reconnectBefore = activeWindow(credentialExpiresAt, now);
    if (reconnectBefore === null) {
      return { state: "disabled", source: "failure", reason: "auth_permanent" };
    }
  }
  const disabled = activeWindow(stats.disabledUntil, now);
  if (disabled !== null) {
    return { state: "disabled", source: "failure", until: disabled, reason: stats.disabledReason };
  }
  const transient = activeWindow(stats.cooldownUntil, now);
  if (transient !== null) {
    return { state: "cooled", kind: "transient", until: transient };
  }
  const refresh = activeRefreshWindow(stats.oauthRefreshFailure, now);
  if (refresh !== null) {
    return { state: "cooled", kind: "refresh", until: refresh };
  }
  if (reconnectBefore !== null) {
    return { state: "available", warning: { kind: "reconnect_before", until: reconnectBefore } };
  }
  return { state: "available" };
}

export function isAccountUsable(availability: AccountAvailability): boolean {
  return availability.state === "available";
}

/**
 * The NARROW deliberate-usage-cooldown check, deliberately NOT the verdict:
 * the cooldown coordinator pre-checks "has a usage cooldown already been
 * written for this account", and that answer must not be masked by an
 * operator disable outranking the usage arm in the verdict.
 */
export function isUsageCooldownActive(
  stats: Pick<AvailabilityStats, "usageCooldownUntil"> | undefined,
  now: number,
): boolean {
  return activeWindow(stats?.usageCooldownUntil, now) !== null;
}

/**
 * The reason the generic (no-meter) strategy writes when a burst of genuine
 * rate-limits trips a flat cooldown. Owned here because two sides read it: the
 * strategy that WRITES it (`agents/cooldown/strategies/generic.ts`) and the
 * failover walk that must tell it apart from a provider-stated window.
 */
export const BURST_USAGE_COOLDOWN_REASON = "rate-limit-burst";

/**
 * Does this recorded `usageCooldownReason` denote a window the PROVIDER stated,
 * rather than a floor we inferred ourselves?
 *
 * The two producers record the difference at mark time, which is the fact this
 * predicate reads -- never a duration heuristic, because "long" and
 * "account-wide" are different things and only one of them is knowable:
 *
 * - `strategies/usage-meter.ts` cools until a maxed account-wide window's own
 *   `resetAt` and names it `reasonForWindow(label)` -> `<label>-limit`
 *   ("weekly-limit", "5h-limit", "usage-limit"). The provider said so, and it
 *   said so about the ACCOUNT, not about one model.
 * - `strategies/generic.ts` cannot see a meter at all. It infers a flat hour
 *   from a burst and names it `rate-limit-burst`. That is our guess about a
 *   throttle, and a throttle really can be model-scoped.
 *
 * Unknown and absent reasons answer FALSE. Every caller uses this to decide
 * whether to SKIP work, so the unknown case must keep today's behaviour (try)
 * rather than invent a skip from a reason nobody wrote.
 */
export function isProviderStatedUsageWindowReason(reason: string | undefined): boolean {
  if (typeof reason !== "string") {
    return false;
  }
  const normalized = reason.trim().toLowerCase();
  if (normalized === BURST_USAGE_COOLDOWN_REASON) {
    return false;
  }
  return normalized.endsWith("-limit");
}

/**
 * Is this account cooled by a provider-stated, account-wide usage window that
 * has not yet reset? Both halves are required: an active `usageCooldownUntil`
 * AND a reason recording that the provider stated the window.
 *
 * This is the question "would a DIFFERENT model on this same account help?" --
 * and for an account-wide window the answer is no, whoever asks.
 */
export function isProviderStatedUsageCooldownActive(
  stats: Pick<AvailabilityStats, "usageCooldownUntil" | "usageCooldownReason"> | undefined,
  now: number,
): boolean {
  return isUsageCooldownActive(stats, now) && isProviderStatedUsageWindowReason(stats?.usageCooldownReason);
}

/**
 * Provider-level availability as the pure join over its accounts' verdicts
 * (ruling 23's choosing surfaces ask one question per provider; this is the
 * one derivation every surface shares instead of composing its own):
 *
 * - ANY account available → the provider is available.
 * - Else the provider recovers when its FIRST account does: the arm with the
 *   earliest `until` wins (cooled or timed-disabled alike); a permanent
 *   operator disable never recovers on its own and so never wins while any
 *   recovering arm exists.
 * - Operator-disabled is reported at provider level ONLY when EVERY account
 *   is operator-disabled — one merely-cooled sibling means the provider
 *   comes back, and the surface must not call it off.
 * - No accounts at all → available (nothing known against it; eligibility
 *   is a different fact and a different filter).
 */
export function aggregateProviderAvailability(verdicts: readonly AccountAvailability[]): AccountAvailability {
  if (verdicts.length === 0) {
    return { state: "available" };
  }
  const blocked = verdicts.filter((verdict) => verdict.state !== "available");
  if (blocked.length < verdicts.length) {
    return { state: "available" };
  }
  if (blocked.every((verdict) => verdict.state === "disabled" && verdict.source === "operator")) {
    const untils = blocked
      .map((verdict) => (verdict.state === "disabled" ? verdict.until : undefined))
      .filter((until): until is number => typeof until === "number");
    // Every account operator-disabled: permanent unless every one is timed.
    return untils.length === blocked.length
      ? { state: "disabled", source: "operator", until: Math.min(...untils) }
      : { state: "disabled", source: "operator" };
  }
  let earliest: AccountAvailability | undefined;
  let earliestUntil = Number.POSITIVE_INFINITY;
  for (const verdict of blocked) {
    const until = verdict.state === "cooled" ? verdict.until : verdict.state === "disabled" ? verdict.until : undefined;
    if (typeof until === "number" && until < earliestUntil) {
      earliest = verdict;
      earliestUntil = until;
    }
  }
  // No recovering arm (e.g. permanent disables mixed with terminal-shaped
  // failure states carrying no window): report the first blocked arm.
  return earliest ?? blocked[0];
}

/** Is a standing operator disable active at `now`? (Permanent, or timed and
 * unexpired.) A disabled account is unusable AND never an automatic
 * cooldown-probe target — probing cannot heal operator intent. */
/** Twin of {@link isOperatorDisableActive} for the agent arm. */
export function isAgentDisableActive(disable: AgentDisable | undefined, now: number): boolean {
  if (!disable) {
    return false;
  }
  return disable.until === undefined || activeWindow(disable.until, now) !== null;
}

export function isOperatorDisableActive(disable: OperatorDisable | undefined, now: number): boolean {
  if (!disable) {
    return false;
  }
  return disable.until === undefined || activeWindow(disable.until, now) !== null;
}

/**
 * The PROVIDER arm of operator intent — ruling 22's third level (#488).
 *
 * Which providers has the operator switched off? Only an EXPLICIT
 * `enabled: false` row is intent: absence of a row is not a disable, because
 * the providers store is not an allowlist (a config-only instance has no rows
 * at all, and reading "no row" as "off" would strand every provider it has).
 * The answer is alias-normalised through the caller's provider-id normaliser,
 * so the switch cannot be defeated by a spelling (kimi-code -> kimi).
 *
 * ONE derivation, consumed everywhere the question is asked: route compile
 * (auto-selection and rules), run-primary admission (explicit, sticky and
 * pinned picks) and the choosing-surface annotation. The model CATALOGUE
 * deliberately does NOT consume it: the catalogue stays the VISIBILITY owner
 * (ruling 23, visible-but-unusable) and admission is the USABILITY owner —
 * both read this one set, so a switched-off provider's models stay on the
 * picker, greyed with the true reason, and cannot become a run primary.
 */
export function resolveOperatorDisabledProviderIds(
  rows: ReadonlyArray<{ id: string; enabled: boolean }>,
  normalize: (id: string) => string,
): ReadonlySet<string> {
  const disabled = new Set<string>();
  for (const row of rows) {
    if (!row.enabled) {
      disabled.add(normalize(row.id));
    }
  }
  return disabled;
}

/** Has the operator switched this provider off? Membership only — the caller
 * supplies the same normaliser it built the set with. */
export function isProviderSwitchedOff(
  providerId: string,
  disabled: ReadonlySet<string>,
  normalize: (id: string) => string,
): boolean {
  return disabled.has(normalize(providerId));
}

/**
 * The MODEL arm of operator intent (ruling 25): which models has the operator
 * ignored? Only `operator_ignored` is intent -- the automatic flags
 * (`not_in_catalog`, `model_not_found`) are faults the chain recovers from on
 * its own and are never reported as the operator's decision. Keys are the
 * stored provider-qualified refs (`provider/model`), as the routing store
 * writes them. ONE derivation for run-primary admission and write-time pin
 * refusal alike; an ignored model never serves, pinned or not ("hence
 * ignored").
 */
export function resolveOperatorIgnoredModelKeys(
  rows: ReadonlyArray<{ modelKey: string; reason: string }>,
): ReadonlySet<string> {
  const ignored = new Set<string>();
  for (const row of rows) {
    if (row.reason === "operator_ignored") {
      ignored.add(row.modelKey);
    }
  }
  return ignored;
}
