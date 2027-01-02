import {
  hasTerminalOAuthRefreshEvidence,
  isAccountUsable,
  isAuthCooldownBypassedProvider,
  isProviderStatedUsageCooldownActive,
  isUsageCooldownActive,
  resolveAccountAvailability,
  resolveUnusableUntil,
} from "../../canon/availability.js";
import { formatApproxDuration } from "../../canon/duration.js";
import { clearModelAccountRefusalsForProfile } from "../../canon/model-account-refusal.js";
import { isPlayerOnePlanProvider, PLAYER_ONE_PLAN_REST_REASON } from "../../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { normalizeProviderId } from "../model-selection.js";
import { parseVirtualAccountProfileId } from "../providers/virtual-account-adapter.js";
import { authProfileDisplayName, readStoredAccounts } from "./accounts.js";
import {
  applyModelCooldownUpdate,
  getActiveModelCooldown,
  normalizeModelCooldownKey,
  pruneModelCooldowns,
} from "./model-cooldowns.js";
import { logAuthProfileFailureStateChange } from "./state-observation.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileFailureReason, AuthProfileStore, ProfileModelCooldown, ProfileUsageStats } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

const authProfileUsageDeps = {
  updateAuthProfileStoreWithLock,
};

export const __testing = {
  setDepsForTest(
    overrides: Partial<{
      updateAuthProfileStoreWithLock: typeof updateAuthProfileStoreWithLock;
    }> | null,
  ) {
    authProfileUsageDeps.updateAuthProfileStoreWithLock =
      overrides?.updateAuthProfileStoreWithLock ?? updateAuthProfileStoreWithLock;
  },
};

const FAILURE_REASON_PRIORITY: AuthProfileFailureReason[] = [
  "auth_permanent",
  "suspended",
  "auth",
  "billing",
  "format",
  "model_not_found",
  "overloaded",
  "timeout",
  "rate_limit",
  "unknown",
];
const FAILURE_REASON_SET = new Set<AuthProfileFailureReason>(FAILURE_REASON_PRIORITY);
const FAILURE_REASON_ORDER = new Map<AuthProfileFailureReason, number>(
  FAILURE_REASON_PRIORITY.map((reason, index) => [reason, index]),
);

// Canon: the bypass vocabulary is owned by canon/availability.ts.
function isAuthCooldownBypassedForProvider(provider: string | undefined): boolean {
  return isAuthCooldownBypassedProvider(provider);
}

// Canon availability: the derivation is owned by canon/availability.ts
// (including the #483 transient-refresh window and the #480 terminal
// exclusion rationale, which moved there with the data). This wrapper keeps
// the historical name and signature for existing consumers.
export function resolveProfileUnusableUntil(
  stats: Pick<ProfileUsageStats, "cooldownUntil" | "disabledUntil" | "usageCooldownUntil" | "oauthRefreshFailure">,
): number | null {
  return resolveUnusableUntil(stats);
}

/**
 * Check if a profile is currently in cooldown (due to rate limits, overload, or other transient failures).
 */
export function isProfileInCooldown(store: AuthProfileStore, profileId: string, now?: number): boolean {
  // Canon availability: one verdict answers usability — operator disable
  // outranks all, deliberate usage cooldowns apply even to bypass providers
  // (operator decision B), the aggregator bypass hides only failure windows,
  // and the #483 transient-refresh window counts. The verdict is a pure
  // derivation; this wrapper keeps the historical name for its ~10 callers.
  //
  // `profileId` is not decoration: it is the only argument that lets the canon
  // class-P injection seam answer for THIS account (#519). Omitting it left
  // account-level predicate faults reaching the reporting surface, which does
  // pass it, while every enforcement consumer of this predicate -- the
  // select.ts candidate filter, the fallback engine's all-cooled displacement,
  // the runner's exhaustion check -- silently saw a healthy account.
  return !isAccountUsable(
    resolveAccountAvailability({
      stats: store.usageStats?.[profileId],
      provider: store.profiles?.[profileId]?.provider,
      profileId,
      operatorDisable: store.operatorDisabled?.[profileId],
      credentialExpiresAt: credentialExpiryOf(store.profiles?.[profileId]),
      now: now ?? Date.now(),
    }),
  );
}

function isActiveUnusableWindow(until: number | undefined, now: number): boolean {
  return typeof until === "number" && Number.isFinite(until) && until > 0 && now < until;
}

/**
 * True when a DELIBERATE usage cooldown (meter at 100% / genuine rate-limit
 * burst) is active for the account -- looking ONLY at `usageCooldownUntil`, not
 * the transient failover backoff in `cooldownUntil`.
 *
 * The cooldown coordinator pre-checks with THIS, not `isProfileInCooldown`,
 * because `markAuthProfileFailure` sets a short transient `cooldownUntil` on the
 * SAME rate-limit just before the coordinator runs; pre-checking the full
 * `isProfileInCooldown` would always short-circuit and the usage/burst cooldown
 * would never be written. This asks the narrower question the coordinator means:
 * "has a usage cooldown already been set for this account?"
 */
export function isProfileInUsageCooldown(store: AuthProfileStore, profileId: string, now?: number): boolean {
  // Deliberately the NARROW canon check, not the verdict: an operator disable
  // outranks the usage arm in the verdict and would mask the coordinator's
  // "has a usage cooldown already been written" pre-check.
  return isUsageCooldownActive(store.usageStats?.[profileId], now ?? Date.now());
}

/**
 * Infer the most likely reason all candidate profiles are currently unavailable.
 *
 * We prefer explicit active `disabledReason` values (for example billing/auth)
 * over generic cooldown buckets, then fall back to failure-count signals.
 */
export function resolveProfilesUnavailableReason(params: {
  store: AuthProfileStore;
  profileIds: string[];
  modelId?: string;
  now?: number;
}): AuthProfileFailureReason | null {
  const now = params.now ?? Date.now();
  const scores = new Map<AuthProfileFailureReason, number>();
  const addScore = (reason: AuthProfileFailureReason, value: number) => {
    if (!FAILURE_REASON_SET.has(reason) || value <= 0 || !Number.isFinite(value)) {
      return;
    }
    scores.set(reason, (scores.get(reason) ?? 0) + value);
  };

  for (const profileId of params.profileIds) {
    const stats = params.store.usageStats?.[profileId];
    if (!stats) {
      continue;
    }

    const disabledActive = isActiveUnusableWindow(stats.disabledUntil, now);
    if (disabledActive && stats.disabledReason && FAILURE_REASON_SET.has(stats.disabledReason)) {
      // Disabled reasons are explicit and high-signal; weight heavily.
      addScore(stats.disabledReason, 1_000);
      continue;
    }
    // Ruling 27: standing terminal refresh evidence is the auth_permanent
    // disable with no window -- it carries no disabledUntil, so score it here.
    if (hasTerminalOAuthRefreshEvidence(stats.oauthRefreshFailure)) {
      addScore("auth_permanent", 1_000);
      continue;
    }

    if (isActiveUnusableWindow(stats.usageCooldownUntil, now)) {
      // A deliberate usage cooldown (meter window at 100% or a genuine
      // rate-limit burst) is an explicit rate-limit verdict; weight it like a
      // disabled reason. Without this, a purely usage-cooled account (only
      // `usageCooldownUntil` set, e.g. a subscription's 5h/weekly limit) scored
      // nothing and the whole provider degraded to "unknown" -- presented as
      // "request failed" instead of "usage limit reached".
      addScore("rate_limit", 1_000);
      continue;
    }

    if (params.modelId && getActiveModelCooldown(params.store, profileId, params.modelId, now)) {
      addScore("rate_limit", 1_000);
      continue;
    }

    const cooldownActive = isActiveUnusableWindow(stats.cooldownUntil, now);
    if (!cooldownActive) {
      continue;
    }

    let recordedReason = false;
    for (const [rawReason, rawCount] of Object.entries(stats.failureCounts ?? {})) {
      const reason = rawReason as AuthProfileFailureReason;
      const count = typeof rawCount === "number" ? rawCount : 0;
      if (!FAILURE_REASON_SET.has(reason) || count <= 0) {
        continue;
      }
      addScore(reason, count);
      recordedReason = true;
    }
    if (!recordedReason) {
      // No failure counts recorded for this cooldown window. Previously this
      // defaulted to "rate_limit", which caused false "rate limit reached"
      // warnings when the actual reason was unknown (e.g. transient network
      // blip or server error without a classified failure count).
      addScore("unknown", 1);
    }
  }

  if (scores.size === 0) {
    // Nothing recorded a cause, yet every candidate is unusable by the canon
    // verdict (switched off by the operator, or cooling with no history): say
    // so, instead of degrading to "unknown" (operator's mai card, 2026-08-21,
    // WHY "failed" with no cause). Any usable candidate means this is not the
    // all-unusable case and the caller keeps its own answer.
    const everyCandidateUnusable =
      params.profileIds.length > 0 &&
      params.profileIds.every(
        (profileId) =>
          !isAccountUsable(
            resolveAccountAvailability({
              stats: params.store.usageStats?.[profileId],
              provider: params.store.profiles[profileId]?.provider,
              // Same reason as isProfileInCooldown (#519): without it the
              // class-P seam cannot answer, and a drill that empties the
              // candidate set would be attributed to "unknown" instead.
              profileId,
              operatorDisable: params.store.operatorDisabled?.[profileId],
              credentialExpiresAt: credentialExpiryOf(params.store.profiles[profileId]),
              now,
            }),
          ),
      );
    return everyCandidateUnusable ? "no_usable_account" : null;
  }

  let best: AuthProfileFailureReason | null = null;
  let bestScore = -1;
  let bestPriority = Number.MAX_SAFE_INTEGER;
  for (const reason of FAILURE_REASON_PRIORITY) {
    const score = scores.get(reason);
    if (typeof score !== "number") {
      continue;
    }
    const priority = FAILURE_REASON_ORDER.get(reason) ?? Number.MAX_SAFE_INTEGER;
    if (score > bestScore || (score === bestScore && priority < bestPriority)) {
      best = reason;
      bestScore = score;
      bestPriority = priority;
    }
  }
  return best;
}

export type ActiveUsageCooldown = {
  profileId: string;
  /** Operator display name, else the signed-in email, else the profile slot name. */
  accountLabel: string;
  until: number;
  /** Machine reason as written by the cooldown coordinator, e.g. "5h-limit". */
  reason?: string;
};

/** Operator display name, else the signed-in email, else the profile slot name (human-formatted for `:via:` profiles). */
export function usageAccountLabel(
  store: AuthProfileStore,
  profileId: string,
  accounts: ReturnType<typeof readStoredAccounts> = readStoredAccounts(store),
): string {
  const profile = store.profiles[profileId];
  const virtualProfile = isVirtualAccountCredential(profile) ? profile : undefined;
  const via = virtualProfile?.via;
  const parsedVia = parseVirtualAccountProfileId(profileId);
  if (via || parsedVia) {
    const viaLabel = via?.label.trim() || parsedVia?.adapter || "";
    const displayEmail = virtualProfile?.display?.email?.trim();
    const baseName =
      authProfileDisplayName(profile) ??
      accounts[profileId]?.email ??
      displayEmail ??
      profile?.email?.trim() ??
      via?.prefix ??
      parsedVia?.prefix ??
      profileId;
    if (!viaLabel) {
      return baseName;
    }
    if (baseName.toLowerCase().includes(`via ${viaLabel.toLowerCase()}`)) {
      return baseName;
    }
    return `${baseName} · via ${viaLabel}`;
  }
  const slotName = profileId.split(":").slice(1).join(":");
  return authProfileDisplayName(profile) ?? accounts[profileId]?.email ?? (slotName || profileId);
}

/**
 * The active DELIBERATE usage cooldowns (`usageCooldownUntil`) among the given
 * profiles, soonest reset first, each labeled with the most user-recognizable
 * name we hold for the account. Powers user-facing "who is limited and until
 * when" copy -- transient failover `cooldownUntil` windows are ignored.
 */
export function listActiveUsageCooldowns(
  store: AuthProfileStore,
  profileIds: string[],
  now?: number,
): ActiveUsageCooldown[] {
  const ts = now ?? Date.now();
  const accounts = readStoredAccounts(store);
  const rows: ActiveUsageCooldown[] = [];
  for (const profileId of profileIds) {
    const stats = store.usageStats?.[profileId];
    if (!stats || !isActiveUnusableWindow(stats.usageCooldownUntil, ts)) {
      continue;
    }
    rows.push({
      profileId,
      accountLabel: usageAccountLabel(store, profileId, accounts),
      until: stats.usageCooldownUntil as number,
      reason: stats.usageCooldownReason,
    });
  }
  rows.sort((a, b) => a.until - b.until);
  return rows;
}

const USAGE_COOLDOWN_REASON_LABELS: Record<string, string> = {
  "5h-limit": "5-hour usage limit",
  "weekly-limit": "weekly usage limit",
  meter: "usage limit",
  "rate-limit-burst": "rate limit",
};

/** The words for a recorded cooldown reason ("5-hour usage limit", "rate limit"); "usage limit" for one it does not know. */
export function usageCooldownReasonLabel(reason: string | undefined): string {
  return (reason && USAGE_COOLDOWN_REASON_LABELS[reason]) || "usage limit";
}

/**
 * One user-facing sentence naming WHO is usage-limited and WHEN it resets,
 * e.g. `Your Claude account (<signed-in email>) hit its 5-hour usage limit;
 * it is usable again in about 25 minutes (09:55 UTC).` -- instead of an opaque
 * "provider is not available". Relative time first because the runtime clock's
 * timezone is not the user's; the absolute time is pinned as UTC. Returns null
 * when nothing is usage-cooled (callers fall back to their generic copy).
 */
export type ReconnectNeededAccount = {
  profileId: string;
  /** Operator display name, else the signed-in email, else the profile slot name. */
  accountLabel: string;
  /** Set when the credential still works: the deadline a reconnect must beat. */
  until?: number;
};

/** The expiry an OAuth profile carries; an API key has none. */
export function credentialExpiryOf(profile: unknown): number | undefined {
  const expires = (profile as { expires?: unknown } | undefined)?.expires;
  return typeof expires === "number" && Number.isFinite(expires) ? expires : undefined;
}

/**
 * Accounts whose sign-in on this instance can no longer be refreshed (ruling
 * 27: terminal refresh evidence is a standing disable until a reconnect). They
 * carry no window, so the cooldown list cannot see them, and a card built from
 * that list alone told the operator "rate-limited, 7 hours to go" about the two
 * accounts on their weekly limit while the third, the one they could actually
 * fix, went unmentioned (tenant-1a2b3c4e, 2026-09-10 20:33Z).
 */
export function listReconnectNeededAccounts(store: AuthProfileStore, profileIds: string[]): ReconnectNeededAccount[] {
  const accounts = readStoredAccounts(store);
  const rows: ReconnectNeededAccount[] = [];
  for (const profileId of profileIds) {
    if (!hasTerminalOAuthRefreshEvidence(store.usageStats?.[profileId]?.oauthRefreshFailure)) {
      continue;
    }
    const accountLabel = usageAccountLabel(store, profileId, accounts);
    const expires = credentialExpiryOf(store.profiles[profileId]);
    const until = expires !== undefined && expires > Date.now() ? expires : undefined;
    rows.push(until !== undefined ? { profileId, accountLabel, until } : { profileId, accountLabel });
  }
  return rows;
}

function formatReconnectNeededSentence(providerLabel: string, accounts: ReconnectNeededAccount[]): string | null {
  if (accounts.length === 0) {
    return null;
  }
  const dead = accounts.filter((a) => a.until === undefined);
  const expiring = accounts.filter((a) => a.until !== undefined);
  const sentences: string[] = [];
  if (dead.length === 1) {
    sentences.push(
      `Your ${providerLabel} account (${dead[0].accountLabel}) needs reconnecting: its sign-in on this instance was rejected. Reconnect it under Admin → Accounts & Pools.`,
    );
  } else if (dead.length > 1) {
    const labels = dead.map((a) => a.accountLabel).join(", ");
    sentences.push(
      `${dead.length} ${providerLabel} accounts (${labels}) need reconnecting: their sign-ins on this instance were rejected. Reconnect them under Admin → Accounts & Pools.`,
    );
  }
  for (const a of expiring) {
    const clock = `${new Date(a.until as number).toISOString().slice(11, 16)} UTC`;
    sentences.push(
      `Your ${providerLabel} account (${a.accountLabel}) still works until ${clock}, but its sign-in on this instance can no longer be refreshed. Reconnect it under Admin → Accounts & Pools before then.`,
    );
  }
  return sentences.join(" ");
}

export function formatUsageCooldownMessage(params: {
  /** Display label for the provider, e.g. "Claude" (pass providerDisplayName). */
  providerLabel: string;
  cooldowns: ActiveUsageCooldown[];
  /** Accounts a reconnect, not time, will bring back. Named after the limited ones. */
  reconnectNeeded?: ReconnectNeededAccount[];
  /**
   * What else is wrong with the other accounts, already worded (`unavailable-accounts.ts`): `leading` before the
   * limited ones (a fault a person must fix, such as a router refusing Arc's key), `trailing` after them (holds that
   * pass by themselves). Either one means the limited accounts are not "All" of them.
   */
  leading?: string | null;
  trailing?: string | null;
  now?: number;
}): string | null {
  const { providerLabel, cooldowns } = params;
  const reconnectSentence = formatReconnectNeededSentence(providerLabel, params.reconnectNeeded ?? []);
  const leading = params.leading?.trim() || null;
  const trailing = params.trailing?.trim() || null;
  const join = (limited: string | null): string | null => {
    const parts = [leading, limited, reconnectSentence, trailing].filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join(" ") : null;
  };
  if (cooldowns.length === 0) {
    return join(null);
  }
  const now = params.now ?? Date.now();
  const soonest = cooldowns[0];
  const resetClock = `${new Date(soonest.until).toISOString().slice(11, 16)} UTC`;
  const resetPhrase = `usable again in ${formatApproxDuration(soonest.until - now)} (${resetClock})`;
  if (cooldowns.length === 1) {
    return join(
      `Your ${providerLabel} account (${soonest.accountLabel}) hit its ${usageCooldownReasonLabel(
        soonest.reason,
      )}; it is ${resetPhrase}.`,
    );
  }
  const labels = cooldowns.map((c) => c.accountLabel).join(", ");
  // "All" is only true when nothing else is wrong with the rest of them.
  const scope = reconnectSentence || leading || trailing ? `${cooldowns.length}` : `All ${cooldowns.length}`;
  return join(`${scope} ${providerLabel} accounts (${labels}) hit their usage limits; the first is ${resetPhrase}.`);
}

/**
 * The soonest recorded probe floor among these accounts, or null when none of
 * them carries one. Used for the "declined, until X" decision log line.
 */
export function getSoonestProbeFloor(store: AuthProfileStore, profileIds: string[]): number | null {
  let soonest: number | null = null;
  for (const profileId of profileIds) {
    const at = store.usageStats?.[profileId]?.nextProbeAt;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) {
      continue;
    }
    if (soonest === null || at < soonest) {
      soonest = at;
    }
  }
  return soonest;
}

/**
 * Is EVERY one of these accounts still inside a probe floor the PROVIDER set?
 *
 * A probe exists to catch recovery that arrives before the recorded reset, so
 * it is worth a real request -- once per floor window. What it is not worth is
 * one request per caller: the passthrough lane retries a failed walk, each
 * retry re-entered the walk, and each entry bought another probe, so a provider
 * that had said `Retry-After: 86400` was asked a dozen times in 80 seconds.
 *
 * The floor is per ACCOUNT and on disk, which is what makes this survive both a
 * restart and a caller that knows nothing about probing. One account whose
 * floor has lapsed (or was never recorded) is enough to allow the probe: the
 * point is to find the account that came back early, and the answer to "may I
 * ask?" defaults to yes.
 */
export function everyProfileInsideProbeFloor(store: AuthProfileStore, profileIds: string[], now?: number): boolean {
  if (profileIds.length === 0) {
    return false;
  }
  const ts = now ?? Date.now();
  return profileIds.every((profileId) => {
    const at = store.usageStats?.[profileId]?.nextProbeAt;
    return typeof at === "number" && Number.isFinite(at) && at > ts;
  });
}

/**
 * Record the earliest this account may be probed again, from a provider's own
 * `Retry-After`. Extend-only, like the usage cooldown: a shorter floor never
 * shortens a longer one, so concurrent writers compose to the same answer.
 *
 * Deliberately NOT capped by the account's `usageCooldownUntil`. The cooldown
 * is when we expect the account back; the floor is when the provider is willing
 * to be asked. Capping the floor at the cooldown would forbid exactly the early
 * recovery the probe exists to find (live: retryAfter 1 day, reset 24 days).
 */
export async function markProfileProbeFloor(params: {
  store: AuthProfileStore;
  profileId: string;
  until: number;
  agentDir?: string;
}): Promise<void> {
  const { store, profileId, until, agentDir } = params;
  if (typeof until !== "number" || !Number.isFinite(until) || until <= 0) {
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }

  const applyExtend = (existing: ProfileUsageStats | undefined): ProfileUsageStats => {
    const current = existing?.nextProbeAt;
    if (typeof current === "number" && Number.isFinite(current) && current >= until) {
      return existing ?? {};
    }
    return { ...existing, nextProbeAt: until };
  };

  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      if (!freshStore.profiles[profileId]) {
        return false;
      }
      updateUsageStatsEntry(freshStore, profileId, applyExtend);
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }
  updateUsageStatsEntry(store, profileId, applyExtend);
}

/**
 * Is EVERY one of these accounts sitting under a provider-stated, account-wide
 * usage window that has not reset yet?
 *
 * Asked by the failover walk before it dispatches a SIBLING MODEL of the same
 * provider. That hop exists because a transient throttle is often model-scoped,
 * so another model on the same accounts can still answer. An account-wide usage
 * window is the opposite: the provider stated a limit about the ACCOUNT, so
 * every model on it is equally blocked and the hop can only buy a full round of
 * doomed HTTP calls (measured on mai, 2026-08-31: 213.7 s for one such hop, one
 * account walk per candidate, with the reset 24 days out).
 *
 * Every half of this fails towards today's behaviour, because the answer gates
 * whether work is SKIPPED: no profiles, a profile with no active window, or a
 * window whose reason nobody recorded all answer false and the walk still tries.
 */
export function everyProfileUnderProviderStatedUsageWindow(
  store: AuthProfileStore,
  profileIds: string[],
  now?: number,
): boolean {
  if (profileIds.length === 0) {
    return false;
  }
  const ts = now ?? Date.now();
  return profileIds.every((profileId) => isProviderStatedUsageCooldownActive(store.usageStats?.[profileId], ts));
}

/**
 * Return the soonest `unusableUntil` timestamp (ms epoch) among the given
 * profiles, or `null` when no profile has a recorded cooldown. Note: the
 * returned timestamp may be in the past if the cooldown has already expired.
 */
export function getSoonestCooldownExpiry(
  store: AuthProfileStore,
  profileIds: string[],
  modelId?: string,
  now?: number,
): number | null {
  let soonest: number | null = null;
  const ts = now ?? Date.now();
  for (const id of profileIds) {
    const stats = store.usageStats?.[id];
    const accountUntil = stats ? resolveProfileUnusableUntil(stats) : null;
    const modelUntil = modelId ? (getActiveModelCooldown(store, id, modelId, ts)?.until ?? null) : null;
    const validAccount =
      typeof accountUntil === "number" && Number.isFinite(accountUntil) && accountUntil > 0 ? accountUntil : null;
    const validModel =
      typeof modelUntil === "number" && Number.isFinite(modelUntil) && modelUntil > 0 ? modelUntil : null;
    const until =
      validAccount !== null && validModel !== null ? Math.max(validAccount, validModel) : (validAccount ?? validModel);
    if (until === null) {
      continue;
    }
    if (soonest === null || until < soonest) {
      soonest = until;
    }
  }
  return soonest;
}

const ROUTER_KEY_PAUSE_MS = 60 * 60_000;

/**
 * Whether a router key whose whole allowance was used up may be asked again: an hour after its last failure, whatever
 * end the pause has. Nothing reads such a key's usage, so only a request shows that its spend cap was raised. The stored
 * end stays, for the message that names it. A Player One key's allowance is read, which lifts its pause by itself.
 */
function isRouterKeyPauseOver(store: AuthProfileStore, profileId: string, now: number): boolean {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const stats = store.usageStats?.[profileId];
  return (
    stats?.usageCooldownReason === PLAYER_ONE_PLAN_REST_REASON &&
    credential?.type === "api_key" &&
    !isVirtualAccountCredential(credential) &&
    !isPlayerOnePlanProvider(credential.provider) &&
    now >= (stats.lastFailureAt ?? 0) + ROUTER_KEY_PAUSE_MS
  );
}

/**
 * Clear expired cooldowns from all profiles in the store.
 *
 * When `cooldownUntil` or `disabledUntil` has passed, the corresponding fields
 * are removed and error counters are reset so the profile gets a fresh start
 * (circuit-breaker half-open → closed). Without this, a stale `errorCount`
 * causes the *next* transient failure to immediately escalate to a much longer
 * cooldown — the root cause of profiles appearing "stuck" after rate limits.
 *
 * `cooldownUntil` and `disabledUntil` are handled independently: if a profile
 * has both and only one has expired, only that field is cleared.
 *
 * Mutates the in-memory store; disk persistence happens lazily on the next
 * store write (e.g. `markAuthProfileUsed` / `markAuthProfileFailure`), which
 * matches the existing save pattern throughout the auth-profiles module.
 *
 * @returns `true` if any profile was modified.
 */
export function clearExpiredCooldowns(store: AuthProfileStore, now?: number): boolean {
  const usageStats = store.usageStats;
  if (!usageStats) {
    return false;
  }

  const ts = now ?? Date.now();
  let mutated = false;

  for (const [profileId, stats] of Object.entries(usageStats)) {
    if (!stats) {
      continue;
    }

    let profileMutated = false;
    const cooldownExpired =
      typeof stats.cooldownUntil === "number" &&
      Number.isFinite(stats.cooldownUntil) &&
      stats.cooldownUntil > 0 &&
      ts >= stats.cooldownUntil;
    const disabledExpired =
      typeof stats.disabledUntil === "number" &&
      Number.isFinite(stats.disabledUntil) &&
      stats.disabledUntil > 0 &&
      ts >= stats.disabledUntil;
    const usageCooldownExpired =
      typeof stats.usageCooldownUntil === "number" &&
      Number.isFinite(stats.usageCooldownUntil) &&
      stats.usageCooldownUntil > 0 &&
      (ts >= stats.usageCooldownUntil || isRouterKeyPauseOver(store, profileId, ts));

    if (cooldownExpired) {
      stats.cooldownUntil = undefined;
      profileMutated = true;
    }
    if (disabledExpired) {
      stats.disabledUntil = undefined;
      stats.disabledReason = undefined;
      stats.disabledCode = undefined;
      profileMutated = true;
    }
    if (usageCooldownExpired) {
      stats.usageCooldownUntil = undefined;
      stats.usageCooldownReason = undefined;
      stats.usageCooldownStartedAt = undefined;
      profileMutated = true;
    }
    // The probe floor expires on its own clock, independently of every window
    // above it: the provider's Retry-After is usually far SHORTER than the
    // reset it accompanies, and leaving a lapsed floor on disk would make the
    // record read as though probing were still withheld.
    if (
      typeof stats.nextProbeAt === "number" &&
      Number.isFinite(stats.nextProbeAt) &&
      stats.nextProbeAt > 0 &&
      ts >= stats.nextProbeAt
    ) {
      stats.nextProbeAt = undefined;
      profileMutated = true;
    }
    if (stats.modelCooldowns) {
      const beforeCount = Object.keys(stats.modelCooldowns).length;
      const pruned = pruneModelCooldowns(stats.modelCooldowns, ts);
      const afterCount = pruned ? Object.keys(pruned).length : 0;
      if (afterCount !== beforeCount) {
        stats.modelCooldowns = pruned;
        profileMutated = true;
      }
    }

    // Reset error counters when ALL cooldowns have expired so the profile gets
    // a fair retry window. Preserves lastFailureAt for the failureWindowMs
    // decay check in computeNextProfileUsageStats. Compared against now
    // because a lingering oauthRefreshFailure record keeps its (possibly
    // past) retryAt until the next refresh attempt replaces it.
    const stillUnusableUntil = resolveProfileUnusableUntil(stats);
    if (profileMutated && (stillUnusableUntil === null || ts >= stillUnusableUntil)) {
      stats.errorCount = 0;
      stats.failureCounts = undefined;
    }

    if (profileMutated) {
      usageStats[profileId] = stats;
      mutated = true;
    }
  }

  return mutated;
}

/**
 * Mark a profile as successfully used. Resets error count and updates lastUsed.
 * Uses store lock to avoid overwriting concurrent usage updates.
 */
export async function markAuthProfileUsed(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  /**
   * When set, also records `lastGood[provider] = profileId` in the same locked
   * write if the profile belongs to that provider (folding `markAuthProfileGood`
   * + `markAuthProfileUsed` into a single lock/save at turn end).
   */
  provider?: string;
}): Promise<void> {
  const { store, profileId, agentDir, provider } = params;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      const profile = freshStore.profiles[profileId];
      if (!profile) {
        return false;
      }
      if (provider && profile.provider === provider && freshStore.lastGood?.[provider] !== profileId) {
        freshStore.lastGood = { ...freshStore.lastGood, [provider]: profileId };
      }
      const now = Date.now();
      // Asked after its hour and not refused: the pause leaves the disk too. Within the hour a reply was asked for earlier.
      const ended = isRouterKeyPauseOver(freshStore, profileId, now)
        ? { usageCooldownUntil: undefined, usageCooldownReason: undefined, usageCooldownStartedAt: undefined }
        : {};
      updateUsageStatsEntry(freshStore, profileId, (existing) =>
        resetUsageStats(existing, { lastUsed: now, ...ended }),
      );
      return true;
    },
  });
  if (updated) {
    if (provider && updated.lastGood) {
      store.lastGood = updated.lastGood;
    }
    store.usageStats = updated.usageStats;
    return;
  }
  const profile = store.profiles[profileId];
  if (!profile) {
    return;
  }
  if (provider && profile.provider === provider) {
    store.lastGood = { ...store.lastGood, [provider]: profileId };
  }
  updateUsageStatsEntry(store, profileId, (existing) => resetUsageStats(existing, { lastUsed: Date.now() }));
  // Keep the caller's local view useful, but never write this stale snapshot
  // after lock acquisition failed: it may contain a pre-rotation credential.
}

export function calculateAuthProfileCooldownMs(errorCount: number): number {
  const normalized = Math.max(1, errorCount);
  return Math.min(
    60 * 60 * 1000, // 1 hour max
    60 * 1000 * 5 ** Math.min(normalized - 1, 3),
  );
}

type ResolvedAuthCooldownConfig = {
  billingBackoffMs: number;
  billingMaxMs: number;
  failureWindowMs: number;
};

function resolveAuthCooldownConfig(params: { cfg?: PlayerOneConfig; providerId: string }): ResolvedAuthCooldownConfig {
  const defaults = {
    billingBackoffHours: 5,
    billingMaxHours: 24,
    failureWindowHours: 24,
  } as const;

  const resolveHours = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

  const cooldowns = params.cfg?.auth?.cooldowns;
  const billingOverride = (() => {
    const map = cooldowns?.billingBackoffHoursByProvider;
    if (!map) {
      return undefined;
    }
    for (const [key, value] of Object.entries(map)) {
      if (normalizeProviderId(key) === params.providerId) {
        return value;
      }
    }
    return undefined;
  })();

  const billingBackoffHours = resolveHours(
    billingOverride ?? cooldowns?.billingBackoffHours,
    defaults.billingBackoffHours,
  );
  const billingMaxHours = resolveHours(cooldowns?.billingMaxHours, defaults.billingMaxHours);
  const failureWindowHours = resolveHours(cooldowns?.failureWindowHours, defaults.failureWindowHours);

  return {
    billingBackoffMs: billingBackoffHours * 60 * 60 * 1000,
    billingMaxMs: billingMaxHours * 60 * 60 * 1000,
    failureWindowMs: failureWindowHours * 60 * 60 * 1000,
  };
}

function calculateAuthProfileBillingDisableMsWithConfig(params: {
  errorCount: number;
  baseMs: number;
  maxMs: number;
}): number {
  const normalized = Math.max(1, params.errorCount);
  const baseMs = Math.max(60_000, params.baseMs);
  const maxMs = Math.max(baseMs, params.maxMs);
  const exponent = Math.min(normalized - 1, 10);
  const raw = baseMs * 2 ** exponent;
  return Math.min(maxMs, raw);
}

// Display rule, not a fourth availability authority: composed entirely of
// canon primitives (the bypass vocabulary and the unusable-horizon
// derivation) with one display-only choice — aggregators hide their
// transient failure windows but surface deliberate usage cooldowns.
export function resolveProfileUnusableUntilForDisplay(store: AuthProfileStore, profileId: string): number | null {
  const stats = store.usageStats?.[profileId];
  if (isAuthCooldownBypassedForProvider(store.profiles[profileId]?.provider)) {
    // Transient backoff is hidden for aggregators, but a deliberate usage
    // cooldown still applies to them and should be surfaced.
    const usageUntil = stats?.usageCooldownUntil;
    return typeof usageUntil === "number" && Number.isFinite(usageUntil) && usageUntil > 0 ? usageUntil : null;
  }
  if (!stats) {
    return null;
  }
  return resolveProfileUnusableUntil(stats);
}

function resetUsageStats(
  existing: ProfileUsageStats | undefined,
  overrides?: Partial<ProfileUsageStats>,
): ProfileUsageStats {
  // NOTE: this does NOT clear `usageCooldownUntil`/`usageCooldownReason`. The
  // deliberate usage cooldown (meter at 100% / genuine burst) is owned by the
  // cooldown subsystem and lifts only on its own expiry (clearExpiredCooldowns)
  // or an explicit clear (clearProfileUsageCooldown / the override below). It
  // must survive routine use-marking: markAuthProfileUsed fires at run-end for
  // the run's profile -- on a single-account/pinned run that is the SAME account
  // that just rate-limited, so resetting it here would wipe the cooldown the
  // moment it was set. Callers that genuinely want it gone pass the override.
  return {
    ...existing,
    errorCount: 0,
    cooldownUntil: undefined,
    disabledUntil: undefined,
    disabledReason: undefined,
    disabledCode: undefined,
    failureCounts: undefined,
    ...overrides,
  };
}

function updateUsageStatsEntry(
  store: AuthProfileStore,
  profileId: string,
  updater: (existing: ProfileUsageStats | undefined) => ProfileUsageStats,
): void {
  store.usageStats = store.usageStats ?? {};
  store.usageStats[profileId] = updater(store.usageStats[profileId]);
}

function keepActiveWindowOrRecompute(params: {
  existingUntil: number | undefined;
  now: number;
  recomputedUntil: number;
}): number {
  const { existingUntil, now, recomputedUntil } = params;
  const hasActiveWindow = typeof existingUntil === "number" && Number.isFinite(existingUntil) && existingUntil > now;
  return hasActiveWindow ? existingUntil : recomputedUntil;
}

function computeNextProfileUsageStats(params: {
  existing: ProfileUsageStats;
  now: number;
  reason: AuthProfileFailureReason;
  cfgResolved: ResolvedAuthCooldownConfig;
  /** The provider's own code for the refusal, when it named one. */
  code?: string;
}): ProfileUsageStats {
  const windowMs = params.cfgResolved.failureWindowMs;
  const windowExpired =
    typeof params.existing.lastFailureAt === "number" &&
    params.existing.lastFailureAt > 0 &&
    params.now - params.existing.lastFailureAt > windowMs;

  // If the previous cooldown has already expired, reset error counters so the
  // profile gets a fresh backoff window. clearExpiredCooldowns() does this
  // in-memory during profile ordering, but the on-disk state may still carry
  // the old counters when the lock-based updater reads a fresh store. Without
  // this check, stale error counts from an expired cooldown cause the next
  // failure to escalate to a much longer cooldown (e.g. 1 min → 25 min).
  const unusableUntil = resolveProfileUnusableUntil(params.existing);
  const previousCooldownExpired = typeof unusableUntil === "number" && params.now >= unusableUntil;

  const shouldResetCounters = windowExpired || previousCooldownExpired;
  const baseErrorCount = shouldResetCounters ? 0 : (params.existing.errorCount ?? 0);
  const nextErrorCount = baseErrorCount + 1;
  const failureCounts = shouldResetCounters ? {} : { ...params.existing.failureCounts };
  failureCounts[params.reason] = (failureCounts[params.reason] ?? 0) + 1;

  const updatedStats: ProfileUsageStats = {
    ...params.existing,
    errorCount: nextErrorCount,
    failureCounts,
    lastFailureAt: params.now,
  };

  if (params.reason === "billing" || params.reason === "auth_permanent" || params.reason === "suspended") {
    const billingCount = failureCounts[params.reason] ?? 1;
    const backoffMs = calculateAuthProfileBillingDisableMsWithConfig({
      errorCount: billingCount,
      baseMs: params.cfgResolved.billingBackoffMs,
      maxMs: params.cfgResolved.billingMaxMs,
    });
    // Keep active disable windows immutable so retries within the window cannot
    // extend recovery time indefinitely.
    updatedStats.disabledUntil = keepActiveWindowOrRecompute({
      existingUntil: params.existing.disabledUntil,
      now: params.now,
      recomputedUntil: params.now + backoffMs,
    });
    updatedStats.disabledReason = params.reason;
    // The code of this refusal; a repeat that names none keeps the one the
    // same refusal named before, and a different refusal drops it.
    const code =
      params.code ?? (params.existing.disabledReason === params.reason ? params.existing.disabledCode : undefined);
    if (code) {
      updatedStats.disabledCode = code;
    } else {
      delete updatedStats.disabledCode;
    }
  } else {
    const backoffMs = calculateAuthProfileCooldownMs(nextErrorCount);
    // Keep active cooldown windows immutable so retries within the window
    // cannot push recovery further out.
    updatedStats.cooldownUntil = keepActiveWindowOrRecompute({
      existingUntil: params.existing.cooldownUntil,
      now: params.now,
      recomputedUntil: params.now + backoffMs,
    });
  }

  return updatedStats;
}

/**
 * Mark a profile as failed for a specific reason. Billing and permanent-auth
 * failures are treated as "disabled" (longer backoff) vs the regular cooldown
 * window.
 */
export async function markAuthProfileFailure(params: {
  store: AuthProfileStore;
  profileId: string;
  reason: AuthProfileFailureReason;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  runId?: string;
  /** The provider's own code for the refusal (`providerRefusalCode`), kept with a disable. */
  code?: string;
}): Promise<void> {
  const { store, profileId, reason, agentDir, cfg, runId, code } = params;
  const profile = store.profiles[profileId];
  if (!profile || isAuthCooldownBypassedForProvider(profile.provider)) {
    return;
  }
  let nextStats: ProfileUsageStats | undefined;
  let previousStats: ProfileUsageStats | undefined;
  let updateTime = 0;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      const profile = freshStore.profiles[profileId];
      if (!profile || isAuthCooldownBypassedForProvider(profile.provider)) {
        return false;
      }
      const now = Date.now();
      const providerKey = normalizeProviderId(profile.provider);
      const cfgResolved = resolveAuthCooldownConfig({
        cfg,
        providerId: providerKey,
      });

      previousStats = freshStore.usageStats?.[profileId];
      updateTime = now;
      const computed = computeNextProfileUsageStats({
        existing: previousStats ?? {},
        now,
        reason,
        cfgResolved,
        ...(code ? { code } : {}),
      });
      nextStats = computed;
      updateUsageStatsEntry(freshStore, profileId, () => computed);
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    if (nextStats) {
      logAuthProfileFailureStateChange({
        runId,
        profileId,
        provider: profile.provider,
        reason,
        previous: previousStats,
        next: nextStats,
        now: updateTime,
      });
    }
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }

  const now = Date.now();
  const providerKey = normalizeProviderId(store.profiles[profileId]?.provider ?? "");
  const cfgResolved = resolveAuthCooldownConfig({
    cfg,
    providerId: providerKey,
  });

  previousStats = store.usageStats?.[profileId];
  const computed = computeNextProfileUsageStats({
    existing: previousStats ?? {},
    now,
    reason,
    cfgResolved,
    ...(code ? { code } : {}),
  });
  nextStats = computed;
  updateUsageStatsEntry(store, profileId, () => computed);
  logAuthProfileFailureStateChange({
    runId,
    profileId,
    provider: store.profiles[profileId]?.provider ?? profile.provider,
    reason,
    previous: previousStats,
    next: nextStats,
    now,
  });
}

/**
 * Mark a profile as transiently failed. Applies exponential backoff cooldown.
 * Cooldown times: 1min, 5min, 25min, max 1 hour.
 * Uses store lock to avoid overwriting concurrent usage updates.
 */
export async function markAuthProfileCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  runId?: string;
}): Promise<void> {
  await markAuthProfileFailure({
    store: params.store,
    profileId: params.profileId,
    reason: "unknown",
    agentDir: params.agentDir,
    runId: params.runId,
  });
}

/**
 * Clear every cooldown/disable layer and in-memory model refusal for a profile (manual reset).
 * Uses store lock to avoid overwriting concurrent usage updates.
 */
export async function clearAuthProfileCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
}): Promise<void> {
  const { store, profileId, agentDir } = params;
  clearModelAccountRefusalsForProfile(profileId);
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      if (!freshStore.usageStats?.[profileId]) {
        return false;
      }

      updateUsageStatsEntry(freshStore, profileId, (existing) =>
        resetUsageStats(existing, {
          usageCooldownUntil: undefined,
          usageCooldownReason: undefined,
          usageCooldownStartedAt: undefined,
          nextProbeAt: undefined,
          modelCooldowns: undefined,
        }),
      );
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return;
  }
  if (!store.usageStats?.[profileId]) {
    return;
  }

  updateUsageStatsEntry(store, profileId, (existing) =>
    resetUsageStats(existing, {
      usageCooldownUntil: undefined,
      usageCooldownReason: undefined,
      usageCooldownStartedAt: undefined,
      nextProbeAt: undefined,
      modelCooldowns: undefined,
    }),
  );
}

/**
 * Lift a `suspended` failure disable in place, on the store being written. The vendor's suspension is not
 * Arc's to time out: when the account's router reports it active again (an appeal won, or the operator
 * switched it back on in the router), the account is usable at once, with no cooldowns.clear. Clears only the
 * disable window, its reason and code, and the `suspended` failure count; the transient cooldown, error count,
 * other failure counts and the usage cooldown stay. Returns true when it changed the store.
 */
export function liftVendorSuspensionDisable(store: AuthProfileStore, profileId: string): boolean {
  const existing = store.usageStats?.[profileId];
  if (existing?.disabledReason !== "suspended") {
    return false;
  }
  // Only the suspension's own fields go: the transient cooldown, error count and other failure counts stay.
  const { suspended: _lifted, ...otherCounts } = existing.failureCounts ?? {};
  updateUsageStatsEntry(store, profileId, (stats) => ({
    ...stats,
    disabledUntil: undefined,
    disabledReason: undefined,
    disabledCode: undefined,
    failureCounts: Object.keys(otherCounts).length > 0 ? otherCounts : undefined,
  }));
  return true;
}

/** The stats less a billing rest, or undefined when none is there: every other rest, reason and count stays. */
function withoutBillingDisable(stats: ProfileUsageStats | undefined): ProfileUsageStats | undefined {
  if (stats?.disabledReason !== "billing") {
    return undefined;
  }
  const { billing: _lifted, ...otherCounts } = stats.failureCounts ?? {};
  return {
    ...stats,
    disabledUntil: undefined,
    disabledReason: undefined,
    disabledCode: undefined,
    failureCounts: Object.keys(otherCounts).length > 0 ? otherCounts : undefined,
  };
}

/**
 * Lift an account's billing rest once the provider has served it again. Read under the store's lock, so a refusal of
 * another kind recorded meanwhile (a rejected key, a suspension) stands. Returns true when a billing rest was lifted.
 */
export async function clearProfileBillingDisable(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
}): Promise<boolean> {
  const { store, profileId, agentDir } = params;
  let lifted = false;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      const next = withoutBillingDisable(freshStore.usageStats?.[profileId]);
      if (!next) {
        return false;
      }
      updateUsageStatsEntry(freshStore, profileId, () => next);
      lifted = true;
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
  }
  return lifted && updated !== null;
}

/**
 * True when any usage/rate-limit pause layer (`usageCooldownUntil`, transient `cooldownUntil`,
 * or an active `modelCooldowns` entry) is currently active on `stats`.
 */
export function hasActiveUsageOrRateLimitCooldown(
  stats: ProfileUsageStats | undefined,
  now: number = Date.now(),
): boolean {
  if (!stats) {
    return false;
  }
  if (
    typeof stats.usageCooldownUntil === "number" &&
    Number.isFinite(stats.usageCooldownUntil) &&
    stats.usageCooldownUntil > now
  ) {
    return true;
  }
  if (typeof stats.cooldownUntil === "number" && Number.isFinite(stats.cooldownUntil) && stats.cooldownUntil > now) {
    return true;
  }
  return pruneModelCooldowns(stats.modelCooldowns, now) !== undefined;
}

/**
 * Clear usage/rate-limit cooldown layers (`usageCooldownUntil`, transient `cooldownUntil`,
 * covered `modelCooldowns`, and `nextProbeAt`) when a fresh authoritative usage snapshot
 * proves quota has reopened. Preserves permanent/billing `disabledUntil` untouched.
 *
 * Lock-aware: when `observedAt` is supplied, rechecks strictly newer (`observedAt > lastFailureAt`)
 * inside the cross-process store lock so a concurrent later 429 can never be erased.
 * When `clearModelCooldowns` is `false` (or a predicate), uncovered model holds are preserved.
 * Returns `true` ONLY when stored cooldown state actually changed.
 */
export async function clearProfileUsageAndRateLimitCooldowns(params: {
  store: AuthProfileStore;
  profileId: string;
  now?: number;
  observedAt?: number;
  clearModelCooldowns?: boolean | ((modelId: string) => boolean);
  onlyIfStats?: (existing: ProfileUsageStats) => boolean;
  agentDir?: string;
}): Promise<boolean> {
  const { store, profileId, agentDir, observedAt } = params;
  const now = params.now ?? Date.now();
  const clearModels = params.clearModelCooldowns ?? true;

  const shouldClearModel = (modelId: string): boolean =>
    typeof clearModels === "function" ? clearModels(modelId) : clearModels;

  const canClearStats = (existing: ProfileUsageStats | undefined): boolean => {
    if (!existing) {
      return false;
    }
    if (params.onlyIfStats && !params.onlyIfStats(existing)) {
      return false;
    }
    if (observedAt !== undefined) {
      if (!Number.isFinite(observedAt)) {
        return false;
      }
      const lastFailureAt = existing.lastFailureAt;
      if (typeof lastFailureAt === "number" && Number.isFinite(lastFailureAt) && observedAt <= lastFailureAt) {
        return false;
      }
    }
    const hasAccountCooldown =
      (typeof existing.usageCooldownUntil === "number" &&
        Number.isFinite(existing.usageCooldownUntil) &&
        existing.usageCooldownUntil > now) ||
      (typeof existing.cooldownUntil === "number" &&
        Number.isFinite(existing.cooldownUntil) &&
        existing.cooldownUntil > now);
    if (hasAccountCooldown) {
      return true;
    }
    const activeModels = pruneModelCooldowns(existing.modelCooldowns, now);
    if (!activeModels) {
      return false;
    }
    return Object.keys(activeModels).some((modelId) => shouldClearModel(modelId));
  };

  const clear = (existing: ProfileUsageStats | undefined): ProfileUsageStats => {
    const keepDisableCounters =
      typeof existing?.disabledUntil === "number" &&
      Number.isFinite(existing.disabledUntil) &&
      existing.disabledUntil > now;
    const activeModels = pruneModelCooldowns(existing?.modelCooldowns, now);
    let remainingModels: ProfileUsageStats["modelCooldowns"] = undefined;
    if (activeModels) {
      for (const [modelId, entry] of Object.entries(activeModels)) {
        if (!shouldClearModel(modelId)) {
          remainingModels ??= {};
          remainingModels[modelId] = entry;
        }
      }
    }
    const keepFailureCounters = keepDisableCounters || remainingModels !== undefined;
    return {
      ...existing,
      usageCooldownUntil: undefined,
      usageCooldownReason: undefined,
      usageCooldownStartedAt: undefined,
      cooldownUntil: undefined,
      modelCooldowns: remainingModels,
      nextProbeAt: undefined,
      ...(keepFailureCounters ? {} : { errorCount: 0, failureCounts: undefined }),
    };
  };

  let lockUpdaterRan = false;
  let changed = false;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      lockUpdaterRan = true;
      if (!canClearStats(freshStore.usageStats?.[profileId])) {
        return false;
      }
      updateUsageStatsEntry(freshStore, profileId, clear);
      changed = true;
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return changed;
  }
  if (lockUpdaterRan) {
    return false;
  }
  if (!canClearStats(store.usageStats?.[profileId])) {
    return false;
  }
  updateUsageStatsEntry(store, profileId, clear);
  return true;
}

/**
 * Set a deliberate per-account usage cooldown: a meter window at 100% (cool
 * until the window resets) or a genuine rate-limit burst (a 1h floor). This is
 * distinct from the transient failover backoff `markAuthProfileFailure` writes
 * to `cooldownUntil`:
 *
 * - Extend-only: never shrinks a longer window (a short burst cooldown cannot
 *   undercut a long meter window), so concurrent writers compose idempotently.
 * - NOT bypassed for aggregators: unlike the transient backoff, a confirmed
 *   usage cooldown sidelines openrouter/kilocode too (operator decision B —
 *   see `isProfileInCooldown`).
 *
 * Lock-aware: the extend runs inside the cross-process store lock, so a second
 * process that races past its own in-memory guard still composes to a no-op.
 */
export async function markProfileUsageCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  until: number;
  reason?: string;
  now?: number;
  /**
   * True when this write was triggered by a live provider failure (429 / quota
   * refusal) rather than a periodic meter reconciliation. Advances `lastFailureAt`
   * monotonically so stale pre-failure meter snapshots cannot clear the new hold.
   */
  recordFailureAt?: boolean;
  agentDir?: string;
}): Promise<void> {
  const { store, profileId, until, reason, now, recordFailureAt, agentDir } = params;
  if (typeof until !== "number" || !Number.isFinite(until) || until <= 0) {
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }

  const ts = typeof now === "number" && Number.isFinite(now) ? now : Date.now();

  const applyExtend = (existing: ProfileUsageStats | undefined): ProfileUsageStats => {
    const current = existing?.usageCooldownUntil;
    const nextLastFailureAt = recordFailureAt
      ? typeof existing?.lastFailureAt === "number" && Number.isFinite(existing.lastFailureAt)
        ? Math.max(existing.lastFailureAt, ts)
        : ts
      : existing?.lastFailureAt;
    // Never shrink a longer window (e.g. a meter reset) with a shorter one.
    if (typeof current === "number" && Number.isFinite(current) && current >= until) {
      if (recordFailureAt && nextLastFailureAt !== existing?.lastFailureAt) {
        return {
          ...existing,
          lastFailureAt: nextLastFailureAt,
        };
      }
      return existing ?? {};
    }
    const wasActive = typeof current === "number" && Number.isFinite(current) && current > ts;
    const usageCooldownStartedAt = wasActive
      ? typeof existing?.usageCooldownStartedAt === "number" && Number.isFinite(existing.usageCooldownStartedAt)
        ? existing.usageCooldownStartedAt
        : undefined
      : ts;
    return {
      ...existing,
      usageCooldownUntil: until,
      usageCooldownReason: reason ?? existing?.usageCooldownReason,
      ...(usageCooldownStartedAt !== undefined ? { usageCooldownStartedAt } : {}),
      ...(nextLastFailureAt !== undefined ? { lastFailureAt: nextLastFailureAt } : {}),
    };
  };

  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      if (!freshStore.profiles[profileId]) {
        return false;
      }
      updateUsageStatsEntry(freshStore, profileId, applyExtend);
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }
  updateUsageStatsEntry(store, profileId, applyExtend);
}

/**
 * Clear only the deliberate usage cooldown for a profile, leaving the
 * transient failover backoff (`cooldownUntil`/`disabledUntil`) to expire on
 * its own. Lock-aware. Use `clearAuthProfileCooldown` for a full reset.
 */
export async function clearProfileUsageCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
}): Promise<void> {
  const { store, profileId, agentDir } = params;
  // The operator's explicit "try it again now" lifts the provider's probe floor
  // too: withholding a probe after being told to retry is the lockout this
  // whole mechanism must never create.
  const clear = (existing: ProfileUsageStats | undefined): ProfileUsageStats => ({
    ...existing,
    usageCooldownUntil: undefined,
    usageCooldownReason: undefined,
    usageCooldownStartedAt: undefined,
    nextProbeAt: undefined,
  });
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      if (typeof freshStore.usageStats?.[profileId]?.usageCooldownUntil !== "number") {
        return false;
      }
      updateUsageStatsEntry(freshStore, profileId, clear);
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return;
  }
  if (typeof store.usageStats?.[profileId]?.usageCooldownUntil !== "number") {
    return;
  }
  updateUsageStatsEntry(store, profileId, clear);
}

/**
 * Record a bounded per-model cooldown on `(profileId, modelId)`, pruning expired entries on write.
 * Separate from account-wide `cooldownUntil` so a single model's limit never benches other models
 * served by the same account.
 */
export async function recordProfileModelCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  modelId: string;
  until: number;
  /** The refusal stated the time (`ProfileModelCooldown.untilGiven`). */
  untilGiven?: boolean;
  reason: string;
  traceId?: string;
  upstreamError?: string;
  now?: number;
  agentDir?: string;
}): Promise<void> {
  const now = params.now ?? Date.now();
  if (!params.store.profiles[params.profileId]) {
    return;
  }
  const probe = applyModelCooldownUpdate(undefined, {
    modelId: params.modelId,
    until: params.until,
    untilGiven: params.untilGiven,
    reason: params.reason,
    traceId: params.traceId,
    upstreamError: params.upstreamError,
    now,
  });
  if (!probe) {
    return;
  }

  const apply = (existing: ProfileUsageStats | undefined): ProfileUsageStats =>
    applyModelCooldownUpdate(existing, {
      modelId: params.modelId,
      until: params.until,
      untilGiven: params.untilGiven,
      reason: params.reason,
      traceId: params.traceId,
      upstreamError: params.upstreamError,
      now,
    }) ??
    existing ??
    {};

  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (freshStore) => {
      if (!freshStore.profiles[params.profileId]) {
        return false;
      }
      updateUsageStatsEntry(freshStore, params.profileId, apply);
      return true;
    },
  });
  if (updated) {
    params.store.usageStats = updated.usageStats;
    return;
  }
  if (!params.store.profiles[params.profileId]) {
    return;
  }
  updateUsageStatsEntry(params.store, params.profileId, apply);
}

/** Clear one model's cooldown (or all `modelCooldowns` when `modelId` is omitted) on a profile. */
export async function clearProfileModelCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  modelId?: string;
  agentDir?: string;
}): Promise<void> {
  const key = params.modelId ? normalizeModelCooldownKey(params.modelId) : undefined;
  const clearOnStore = (target: AuthProfileStore): boolean => {
    const stats = target.usageStats?.[params.profileId];
    if (!stats?.modelCooldowns) {
      return false;
    }
    if (!key) {
      stats.modelCooldowns = undefined;
      return true;
    }
    if (!Object.hasOwn(stats.modelCooldowns, key)) {
      return false;
    }
    delete stats.modelCooldowns[key];
    if (Object.keys(stats.modelCooldowns).length === 0) {
      stats.modelCooldowns = undefined;
    }
    return true;
  };

  let cleared = false;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (freshStore) => {
      cleared = clearOnStore(freshStore);
      return cleared;
    },
  });
  if (updated && cleared) {
    params.store.usageStats = updated.usageStats;
    return;
  }
  clearOnStore(params.store);
}

/**
 * Restore a previously recorded per-model cooldown entry verbatim when a failed probe must leave the stated time
 * unchanged (never shortening, extending, or dropping `untilGiven`).
 */
export async function restoreProfileModelCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  modelId: string;
  cooldown: ProfileModelCooldown;
  now?: number;
  agentDir?: string;
}): Promise<void> {
  const key = normalizeModelCooldownKey(params.modelId);
  const now = params.now ?? Date.now();
  if (!key || !Number.isFinite(params.cooldown.until) || params.cooldown.until <= now) {
    return;
  }
  const restoreOnStore = (target: AuthProfileStore): boolean => {
    if (!target.profiles[params.profileId]) {
      return false;
    }
    const existing = target.usageStats?.[params.profileId];
    const pruned = pruneModelCooldowns(existing?.modelCooldowns, now) ?? {};
    pruned[key] = { ...params.cooldown };
    updateUsageStatsEntry(target, params.profileId, (prev) => ({
      ...prev,
      modelCooldowns: pruneModelCooldowns(pruned, now),
    }));
    return true;
  };
  let restored = false;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (freshStore) => {
      restored = restoreOnStore(freshStore);
      return restored;
    },
  });
  if (updated && restored) {
    params.store.usageStats = updated.usageStats;
    return;
  }
  restoreOnStore(params.store);
}
