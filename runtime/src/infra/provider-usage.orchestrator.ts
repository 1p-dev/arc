import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ProviderAuth, UsageReadSkip } from "./provider-usage.auth.js";
import { resolveUsageProviderLabel } from "./provider-usage.shared.js";
import type {
  ProviderUsageRefreshIssue,
  ProviderUsageSnapshot,
  UsageProviderId,
  UsageSummary,
} from "./provider-usage.types.js";

const MINUTE_MS = 60_000;

const log = createSubsystemLogger("provider-usage");

/** Logged once per read a skip held back (at most once per due read), with the profile and the reason. */
export const USAGE_READ_SKIPPED_EVENT = "usage-read-skipped";

/** What a router-paused account's meter says in place of figures: the same words its account badge uses. */
export const PAUSED_IN_ROUTER_USAGE_ERROR = "Disabled in CLIProxyAPI";

/** What a skipped account's meter says in place of figures, by why it is skipped. */
export const USAGE_READ_SKIPPED_ERRORS: Readonly<Record<UsageReadSkip, string>> = {
  not_used_in_arc: "Usage not read: not used in Arc",
  turned_off: "Usage not read: turned off",
  paused_in_router: PAUSED_IN_ROUTER_USAGE_ERROR,
};
const MAX_BACKOFF_MS = 60 * MINUTE_MS;
export const USAGE_MAX_BACKOFF_MS = MAX_BACKOFF_MS;

/**
 * Usage refresh's bounded rate-limit backoff ladder for one provider policy: starts at
 * `max(minimumIntervalMs, rateLimitBackoffMs)` on failure 1, doubles per consecutive failure, and caps at
 * `USAGE_MAX_BACKOFF_MS` (60 min). Shared with the free-trial long-pause probe so both obey one rate rule.
 */
export function computeUsageRateLimitBackoffMs(policy: ProviderUsagePolicy, failureCount: number): number {
  const failures = Math.max(1, Math.floor(failureCount));
  const adaptive = Math.min(USAGE_MAX_BACKOFF_MS, policy.rateLimitBackoffMs * 2 ** (failures - 1));
  return Math.max(policy.minimumIntervalMs, adaptive);
}
/**
 * A just-connected account often fails its first usage read because data the
 * reader needs (account identity, entitlements) lands moments after the
 * credential does. Serving that account the full per-provider floor means the
 * operator opens the page they just connected and finds nothing for minutes.
 *
 * These retries are deliberately few and only ever apply before the first
 * successful reading: a provider that is genuinely unable to report usage falls
 * back to the normal floor after them, so this can never become a retry loop.
 */
const FIRST_READ_RETRY_DELAY_MS = 15_000;
const FIRST_READ_FAST_RETRIES = 2;
/**
 * How often a manual refresh may clear the floors for one account.
 *
 * An operator asking for a reading now is a good reason to skip a ten-minute
 * poll cadence. A button pressed six times in six seconds is not six good
 * reasons, and without this the override is an unbounded request loop aimed at
 * a provider that has usually just asked us to slow down.
 */
const MANUAL_OVERRIDE_MIN_INTERVAL_MS = 30_000;
const DEFAULT_PROVIDER_CONCURRENCY = 2;
const DEFAULT_USAGE_POLICY: ProviderUsagePolicy = {
  enabled: true,
  scheduled: true,
  concurrency: 2,
  minimumIntervalMs: 5 * MINUTE_MS,
  normalIntervalMs: 5 * MINUTE_MS,
  rateLimitBackoffMs: 5 * MINUTE_MS,
};

export type ProviderUsagePolicy = {
  enabled: boolean;
  scheduled: boolean;
  /**
   * Read only when someone asks for usage (`usage.status`, a status command), never in the background for account
   * placement. A router's one snapshot carries no account, so placement can't use it anyway, and its reads reach
   * the vendors through the router (router plan v2, question 6).
   */
  onDemandOnly?: true;
  concurrency: number;
  minimumIntervalMs: number;
  normalIntervalMs: number;
  rateLimitBackoffMs: number;
};

export const PROVIDER_USAGE_POLICIES: Record<UsageProviderId, ProviderUsagePolicy> = {
  anthropic: {
    enabled: true,
    scheduled: true,
    concurrency: 1,
    minimumIntervalMs: 5 * MINUTE_MS,
    normalIntervalMs: 10 * MINUTE_MS,
    rateLimitBackoffMs: 15 * MINUTE_MS,
  },
  "openai-codex": {
    enabled: true,
    scheduled: true,
    concurrency: 2,
    minimumIntervalMs: MINUTE_MS,
    normalIntervalMs: 2 * MINUTE_MS,
    rateLimitBackoffMs: 5 * MINUTE_MS,
  },
  // A CLIProxyAPI router: one management read of its accounts, plus a quota fetch per account its quota plugin
  // covers. Read only when someone asks (usage.status), at most every 2 minutes (router plan v2, question 6).
  cliproxy: {
    enabled: true,
    scheduled: true,
    onDemandOnly: true,
    concurrency: 1,
    minimumIntervalMs: 2 * MINUTE_MS,
    normalIntervalMs: 2 * MINUTE_MS,
    rateLimitBackoffMs: 5 * MINUTE_MS,
  },
  "player-one-provider": {
    enabled: true,
    scheduled: true,
    concurrency: 1,
    minimumIntervalMs: 2 * MINUTE_MS,
    normalIntervalMs: 5 * MINUTE_MS,
    rateLimitBackoffMs: 5 * MINUTE_MS,
  },
  "github-copilot": {
    enabled: true,
    scheduled: true,
    concurrency: 2,
    minimumIntervalMs: 5 * MINUTE_MS,
    normalIntervalMs: 5 * MINUTE_MS,
    rateLimitBackoffMs: 5 * MINUTE_MS,
  },
  kimi: {
    enabled: true,
    scheduled: true,
    concurrency: 1,
    minimumIntervalMs: 5 * MINUTE_MS,
    normalIntervalMs: 5 * MINUTE_MS,
    rateLimitBackoffMs: 5 * MINUTE_MS,
  },
  minimax: {
    enabled: true,
    scheduled: true,
    concurrency: 2,
    minimumIntervalMs: 5 * MINUTE_MS,
    normalIntervalMs: 5 * MINUTE_MS,
    rateLimitBackoffMs: 5 * MINUTE_MS,
  },
  moonshot: {
    enabled: true,
    scheduled: true,
    concurrency: 1,
    minimumIntervalMs: 5 * MINUTE_MS,
    normalIntervalMs: 5 * MINUTE_MS,
    rateLimitBackoffMs: 5 * MINUTE_MS,
  },
  zai: {
    enabled: true,
    scheduled: true,
    concurrency: 2,
    minimumIntervalMs: 5 * MINUTE_MS,
    normalIntervalMs: 5 * MINUTE_MS,
    rateLimitBackoffMs: 5 * MINUTE_MS,
  },
  // Retired provider (D-1215): keep explicitly disabled so leftover profiles never trigger a usage read.
  "google-gemini-cli": {
    enabled: false,
    scheduled: false,
    concurrency: 1,
    minimumIntervalMs: 0,
    normalIntervalMs: 0,
    rateLimitBackoffMs: 0,
  },
  // An undocumented billing read (the Grok CLI's), so read it gently and
  // back off hard when it pushes back.
  xai: {
    enabled: true,
    scheduled: true,
    concurrency: 1,
    minimumIntervalMs: 5 * MINUTE_MS,
    normalIntervalMs: 5 * MINUTE_MS,
    rateLimitBackoffMs: 15 * MINUTE_MS,
  },
  xiaomi: {
    enabled: true,
    scheduled: false,
    concurrency: 1,
    minimumIntervalMs: 0,
    normalIntervalMs: 0,
    rateLimitBackoffMs: 0,
  },
};

/**
 * Per-account vendor usage policy for a derived Claude or Codex sign-in behind a router (`cliproxy:aN`):
 * 10-minute normal schedule, immediate first read when none is held, no read on page load within the floor,
 * and 429 backoff honoring Retry-After or doubling the 10-minute interval (20m, 40m, capped at 60m).
 */
export const ROUTER_VENDOR_ACCOUNT_USAGE_POLICY: ProviderUsagePolicy = {
  enabled: true,
  scheduled: true,
  onDemandOnly: true,
  concurrency: 1,
  minimumIntervalMs: 10 * MINUTE_MS,
  normalIntervalMs: 10 * MINUTE_MS,
  rateLimitBackoffMs: 20 * MINUTE_MS,
};

export function resolveProviderUsagePolicy(provider: UsageProviderId, isVirtual = false): ProviderUsagePolicy {
  if (isVirtual) {
    return ROUTER_VENDOR_ACCOUNT_USAGE_POLICY;
  }
  return PROVIDER_USAGE_POLICIES[provider] ?? DEFAULT_USAGE_POLICY;
}

function resolveUsagePolicy(auth: ProviderAuth): ProviderUsagePolicy {
  return resolveProviderUsagePolicy(auth.provider, Boolean(auth.virtualAccount));
}

export type ProviderUsageInvalidationTarget = {
  profileId?: string;
  provider?: UsageProviderId;
  accountId?: string;
};

type AccountState = {
  key: string;
  auth: ProviderAuth;
  epoch: number;
  invalidated: boolean;
  inFlight?: Promise<void>;
  lastObserved?: ProviderUsageSnapshot;
  lastSuccessful?: ProviderUsageSnapshot;
  observedAt?: number;
  lastSuccessAt?: number;
  nextRefreshAt: number;
  rateLimitFailures: number;
  /** Failed reads before this account ever produced one, capped by the fast-retry budget. */
  firstReadFailures: number;
  /** Something changed the account's usage at the provider: the next load reads it anew (`requestReread`). */
  rereadDue?: boolean;
  /** When a manual refresh last cleared this account's floor, for rate-limiting the override itself. */
  lastManualOverrideAt?: number;
  refreshIssue?: ProviderUsageRefreshIssue;
  /** Why no read is made for this account now: its meter says so, and reads neither stale nor failed. */
  readSkip?: UsageReadSkip;
};

export type UsageRefreshContext = {
  /** Previously committed successful snapshot for this account, if any. */
  previous?: ProviderUsageSnapshot;
  /** True when this refresh was triggered by an explicit operator force-refresh. */
  force?: boolean;
};

export type UsageCommitPatch = {
  plan?: string;
  planObservedAt?: number;
};

type LoadAccountsOptions = {
  auths: ProviderAuth[];
  now: number;
  force?: boolean;
  /**
   * Await any refresh that is due and starts (or is already in flight) without
   * bypassing any floor, normal interval, rate-limit backoff, or Retry-After.
   */
  awaitRefresh?: boolean;
  read: (auth: ProviderAuth, context?: UsageRefreshContext) => Promise<ProviderUsageSnapshot>;
  /** Invoked ONLY when a non-error snapshot is accepted for the current state generation. */
  onCommit?: (
    snapshot: ProviderUsageSnapshot,
    auth: ProviderAuth,
    context?: UsageRefreshContext,
  ) => void | UsageCommitPatch | Promise<void | UsageCommitPatch>;
};

function accountKey(auth: ProviderAuth): string {
  if (auth.profileId) {
    return `profile:${auth.profileId}`;
  }
  return `provider:${auth.provider}/account:${auth.accountId ?? "default"}`;
}

function targetMatches(state: AccountState, target?: ProviderUsageInvalidationTarget): boolean {
  if (!target) {
    return true;
  }
  if (target.profileId) {
    return state.auth.profileId === target.profileId;
  }
  if (target.provider && state.auth.provider !== target.provider) {
    return false;
  }
  if (target.accountId !== undefined && state.auth.accountId !== target.accountId) {
    return false;
  }
  return Boolean(target.provider || target.accountId !== undefined);
}

function isRateLimit(snapshot: ProviderUsageSnapshot): boolean {
  return snapshot.issue?.reason === "rate_limit" || /^HTTP 429(?:\b|:)/i.test(snapshot.error ?? "");
}

function isSignedOutIssue(issue: ProviderUsageRefreshIssue | undefined): boolean {
  const reason = issue?.issue?.reason;
  return reason === "auth" || reason === "auth_permanent" || issue?.message.trim() === "Signed out";
}

function issueFromSnapshot(snapshot: ProviderUsageSnapshot, observedAt: number): ProviderUsageRefreshIssue {
  return {
    message: snapshot.error ?? "Provider usage refresh failed",
    observedAt,
    retryAt: snapshot.refreshIssue?.retryAt,
    issue: snapshot.issue ?? snapshot.refreshIssue?.issue,
  };
}

function stripCoordinatorMetadata(snapshot: ProviderUsageSnapshot): ProviderUsageSnapshot {
  const {
    observedAt: _observedAt,
    lastSuccessAt: _lastSuccessAt,
    nextRefreshAt: _nextRefreshAt,
    refreshing: _refreshing,
    stale: _stale,
    refreshIssue: _refreshIssue,
    ...value
  } = snapshot;
  return value;
}

function placeholderSnapshot(state: AccountState): ProviderUsageSnapshot {
  const viaRef = state.auth.virtualAccount?.via.ref;
  const fallbackPlan = state.auth.account?.planLabel ?? state.auth.account?.plan;
  const fallbackPlanObservedAt = fallbackPlan ? state.auth.account?.fetchedAt : undefined;
  return {
    provider: state.auth.provider,
    displayName: resolveUsageProviderLabel(state.auth.provider),
    windows: [],
    profileId: state.auth.profileId,
    accountId: state.auth.accountId,
    accountLabel: state.auth.displayName ?? state.auth.account?.email ?? state.auth.account?.name,
    ...(state.auth.viaLabel ? { viaLabel: state.auth.viaLabel } : {}),
    ...(viaRef ? { viaRef } : {}),
    plan: fallbackPlan,
    ...(fallbackPlanObservedAt !== undefined ? { planObservedAt: fallbackPlanObservedAt } : {}),
    ...(state.auth.usageKind ? { usageKind: state.auth.usageKind } : {}),
  };
}

/**
 * A skipped account's meter: no figures (old ones would read as current) and why it is not read. It carries `error`,
 * so the cooldown reconciler and the plan sync never take it as a fresh reading.
 */
function skippedReadSnapshot(state: AccountState, readSkip: UsageReadSkip): ProviderUsageSnapshot {
  return {
    ...placeholderSnapshot(state),
    status: "disabled",
    error: USAGE_READ_SKIPPED_ERRORS[readSkip],
    refreshing: false,
    stale: false,
  };
}

function projectState(state: AccountState, now: number): ProviderUsageSnapshot {
  if (state.readSkip) {
    return skippedReadSnapshot(state, state.readSkip);
  }
  const base = state.lastSuccessful ?? state.lastObserved ?? placeholderSnapshot(state);
  const currentAccountLabel = state.auth.displayName ?? state.auth.account?.email ?? state.auth.account?.name;
  const currentAccountId = state.auth.account?.accountId ?? state.auth.accountId;
  const viaLabel = state.auth.viaLabel ?? base.viaLabel;
  const viaRef = base.viaRef ?? state.auth.virtualAccount?.via.ref;
  const stale =
    state.invalidated ||
    Boolean(state.refreshIssue) ||
    Boolean(state.inFlight && state.lastSuccessful) ||
    (Boolean(state.lastSuccessful) && now >= state.nextRefreshAt);
  const status =
    state.lastObserved?.status === "needs-sign-in" ? "needs-sign-in" : (base.status ?? state.lastObserved?.status);
  const plan = base.plan ?? state.auth.account?.planLabel ?? state.auth.account?.plan;
  const planObservedAt = base.plan
    ? (base.planObservedAt ?? state.lastSuccessAt)
    : plan
      ? state.auth.account?.fetchedAt
      : undefined;
  return {
    ...base,
    profileId: state.auth.profileId ?? base.profileId,
    accountLabel: currentAccountLabel ?? base.accountLabel,
    ...(viaLabel ? { viaLabel } : {}),
    ...(viaRef ? { viaRef } : {}),
    accountId: currentAccountId ?? base.accountId,
    plan,
    ...(planObservedAt !== undefined ? { planObservedAt } : {}),
    ...(status ? { status } : {}),
    observedAt: state.observedAt,
    lastSuccessAt: state.lastSuccessAt,
    nextRefreshAt: state.nextRefreshAt,
    refreshing: Boolean(state.inFlight),
    stale,
    refreshIssue: state.refreshIssue,
  };
}

function summaryObservedAt(providers: ProviderUsageSnapshot[], fallback: number): number {
  const observations = providers
    .map((snapshot) => snapshot.lastSuccessAt ?? snapshot.observedAt)
    .filter((value): value is number => value !== undefined);
  return observations.length > 0 ? Math.min(...observations) : fallback;
}

class ProviderConcurrencyGate {
  private readonly active = new Map<UsageProviderId, number>();
  private readonly waiters = new Map<UsageProviderId, Array<() => void>>();

  public constructor(private readonly limitForProvider: (provider: UsageProviderId) => number) {}

  public async run<T>(provider: UsageProviderId, task: () => Promise<T>): Promise<T> {
    await this.acquire(provider);
    try {
      return await task();
    } finally {
      this.release(provider);
    }
  }

  private async acquire(provider: UsageProviderId): Promise<void> {
    if ((this.active.get(provider) ?? 0) < this.limitForProvider(provider)) {
      this.active.set(provider, (this.active.get(provider) ?? 0) + 1);
      return;
    }
    await new Promise<void>((resolve) => {
      const queue = this.waiters.get(provider) ?? [];
      queue.push(resolve);
      this.waiters.set(provider, queue);
    });
  }

  private release(provider: UsageProviderId): void {
    const queue = this.waiters.get(provider);
    const next = queue?.shift();
    if (queue?.length === 0) {
      this.waiters.delete(provider);
    }
    if (next) {
      // Transfer the released slot directly to the queued request.
      next();
      return;
    }
    this.active.set(provider, Math.max(0, (this.active.get(provider) ?? 1) - 1));
  }
}

export class ProviderUsageOrchestrator {
  private readonly states = new Map<string, AccountState>();
  private gate: ProviderConcurrencyGate;
  /**
   * Providers a finished load has covered, so their plugins are compiled.
   * Plugins are cached per provider (`plugins/provider-runtime.ts`), so warmth
   * is too: one provider's load warms no other.
   */
  private readonly warmProviders = new Set<UsageProviderId>();

  public constructor(private readonly providerConcurrency?: number) {
    this.gate = this.createGate();
  }

  public invalidate(target?: ProviderUsageInvalidationTarget): void {
    for (const state of this.states.values()) {
      if (!targetMatches(state, target)) {
        continue;
      }
      state.epoch += 1;
      state.invalidated = true;
      // The obsolete request may still complete for its original caller, but it
      // cannot repopulate this state. New callers keep joining it, so invalidation
      // never creates a second request inside the floor it established.
    }
  }

  /**
   * Arc itself just changed these accounts' usage at the provider (a limit reset was used), so what is held, and any
   * read already on its way, is from before. The next load waits that read out, drops it, and reads once more. Our own
   * floors don't apply to it; a provider's own retry time still does.
   */
  public requestReread(target: ProviderUsageInvalidationTarget): void {
    this.invalidate(target);
    for (const state of this.states.values()) {
      if (targetMatches(state, target)) {
        state.rereadDue = true;
      }
    }
  }

  public clearSignedOutHold(target: ProviderUsageInvalidationTarget, rereadIfHealthy = false): boolean {
    let cleared = false;
    for (const state of this.states.values()) {
      if (!targetMatches(state, target)) {
        continue;
      }
      const signedOut = isSignedOutIssue(state.refreshIssue) || state.lastObserved?.status === "needs-sign-in";
      if (!signedOut && !(rereadIfHealthy && !state.refreshIssue)) {
        continue;
      }
      state.epoch += 1;
      state.invalidated = true;
      state.rereadDue = true;
      if (signedOut) {
        state.refreshIssue = undefined;
        state.lastObserved = state.lastSuccessful;
        state.nextRefreshAt = 0;
      }
      cleared = true;
    }
    return cleared;
  }

  /**
   * Every account's latest snapshot as `load` projects it, starting no read and waiting for none: for a reader that
   * must not add a request of its own (the account placer), and takes what the scheduled reads already hold.
   */
  public peekSnapshots(now: number): ProviderUsageSnapshot[] {
    return [...this.states.values()].map((state) => projectState(state, now));
  }

  /**
   * Held snapshot for `profileId` while its floor, normal interval, rate-limit
   * backoff, provider Retry-After, or an in-flight read still holds (unless a
   * reread is due). Callers that must not resolve or refresh credentials inside
   * an active floor check this before loading auth.
   */
  public peekBlockedProfile(profileId: string, now: number): ProviderUsageSnapshot | undefined {
    const state = this.states.get(`profile:${profileId}`);
    if (!state || state.rereadDue === true) {
      return undefined;
    }
    const retryAt = state.refreshIssue?.retryAt ?? 0;
    if (!state.inFlight && now >= state.nextRefreshAt && now >= retryAt) {
      return undefined;
    }
    return projectState(state, now);
  }

  /** Test isolation only. Production invalidation must retain policy deadlines. */
  public reset(): void {
    this.states.clear();
    this.gate = this.createGate();
    this.warmProviders.clear();
  }

  /**
   * What is held now, with no read and no wait: every account a load has
   * seen, as `load` would project it, and the providers a finished load has
   * covered, whose next load compiles no plugin on the event loop.
   */
  public peek(now: number): { warmProviders: UsageProviderId[]; providers: ProviderUsageSnapshot[] } {
    return {
      warmProviders: [...this.warmProviders],
      providers: [...this.states.values()].map((state) => projectState(state, now)),
    };
  }

  public async load(options: LoadAccountsOptions): Promise<UsageSummary> {
    const orderedStates: AccountState[] = [];
    const firstLoads: Promise<void>[] = [];
    const seen = new Set<string>();

    for (const auth of options.auths) {
      const policy = resolveUsagePolicy(auth);
      if (!policy.enabled) {
        continue;
      }
      const key = accountKey(auth);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      let state = this.states.get(key);
      let credentialChanged = false;
      if (!state) {
        state = {
          key,
          auth,
          epoch: 0,
          invalidated: false,
          nextRefreshAt: options.now,
          rateLimitFailures: 0,
          firstReadFailures: 0,
        };
        this.states.set(key, state);
      } else {
        const viaRefChanged = auth.virtualAccount?.via.ref !== state.auth.virtualAccount?.via.ref;
        const accountIdChanged =
          (auth.account?.accountId ?? auth.accountId) !== (state.auth.account?.accountId ?? state.auth.accountId);
        credentialChanged =
          (auth.token.length > 0 && state.auth.token !== auth.token) || viaRefChanged || accountIdChanged;
        state.auth = auth;
        if (credentialChanged) {
          // A newly issued credential (or re-bound virtual account ref/accountId) is
          // the one safe reason to bypass the old credential's request floor or
          // auth-error backoff. Invalidate its generation so a late response cannot
          // overwrite or persist metadata for the current account.
          state.epoch += 1;
          state.invalidated = true;
          state.nextRefreshAt = options.now;
          state.rateLimitFailures = 0;
          if (viaRefChanged) {
            state.lastSuccessful = undefined;
            state.lastObserved = undefined;
            state.observedAt = undefined;
            state.lastSuccessAt = undefined;
            state.refreshIssue = undefined;
          }
        }
      }
      if (options.force) {
        state.invalidated = true;
        this.applyManualOverride(state, options.now);
      }
      orderedStates.push(state);

      if (this.holdSkippedRead(state, policy, options.now)) {
        continue;
      }

      if (!policy.scheduled) {
        if (!state.lastObserved) {
          const pending = this.startRefresh(state, policy, options.now, options.read, options.onCommit, options.force);
          if (pending) {
            firstLoads.push(pending);
          }
        }
        continue;
      }

      const reread = state.rereadDue === true;
      if (reread) {
        state.rereadDue = false;
        state.nextRefreshAt = Math.max(options.now, state.refreshIssue?.retryAt ?? 0);
      }
      const hadObservation = Boolean(state.lastObserved || state.lastSuccessful);
      const readAnew = credentialChanged || reread;
      const pending = readAnew
        ? this.startRefreshAfterInFlight(state, policy, options.now, options.read, options.onCommit, options.force)
        : this.startRefresh(state, policy, options.now, options.read, options.onCommit, options.force);
      if (pending && (!hadObservation || options.force || readAnew || options.awaitRefresh)) {
        firstLoads.push(pending);
      }
    }

    await Promise.all(firstLoads);
    const providers = orderedStates.map((state) => projectState(state, options.now));
    return {
      updatedAt: summaryObservedAt(providers, options.now),
      providers,
    };
  }

  /**
   * Whether this account's read is held back (`ProviderAuth.readSkip`: not used in Arc, turned off, or paused in the router), so
   * no read starts. A read is a call about the account to its vendor, with its own sign-in, which each of those is
   * meant to stop. Each read that falls due while held is logged once and moves the next due time on by the normal
   * interval, so the log carries one line per skipped read, not one per poll. Once nothing holds it, the next load
   * reads at once.
   */
  private holdSkippedRead(state: AccountState, policy: ProviderUsagePolicy, now: number): boolean {
    const readSkip = state.auth.readSkip;
    if (!readSkip) {
      if (state.readSkip) {
        state.readSkip = undefined;
        state.nextRefreshAt = now;
      }
      return false;
    }
    state.readSkip = readSkip;
    if (!state.inFlight && now >= state.nextRefreshAt) {
      log.info(`evt=${USAGE_READ_SKIPPED_EVENT} profile=${state.auth.profileId ?? state.key} reason=${readSkip}`);
      state.nextRefreshAt = now + policy.normalIntervalMs;
    }
    return true;
  }

  /** Serialize a credential-change refresh behind any obsolete request. */
  private startRefreshAfterInFlight(
    state: AccountState,
    policy: ProviderUsagePolicy,
    now: number,
    read: LoadAccountsOptions["read"],
    onCommit?: LoadAccountsOptions["onCommit"],
    force?: boolean,
  ): Promise<void> | undefined {
    const obsolete = state.inFlight;
    if (!obsolete) {
      return this.startRefresh(state, policy, now, read, onCommit, force);
    }
    return obsolete.then(async () => {
      await this.startRefresh(state, policy, now, read, onCommit, force);
    });
  }

  /**
   * A manual refresh clears the floors WE chose: the poll cadence, the minimum
   * interval, our own exponential rate-limit backoff. The operator is standing
   * in front of the panel asking for a reading now, and is the one who carries
   * the cost of asking. `force` reaches here from that button.
   *
   * Two things it does not clear. A provider's own retryAt, read from its
   * Retry-After: when a provider has said "come back at T", ignoring it is how
   * an account gets penalised, and the operator cannot consent on the
   * provider's behalf. (The first-read fast retry already follows this rule.)
   * And its own repetition, hence the interval above.
   *
   * `rateLimitFailures` is deliberately left standing, so a forced attempt that
   * fails again continues the escalation from where it was instead of dropping
   * back to the bottom rung of the ladder every time the operator asks.
   */
  private applyManualOverride(state: AccountState, now: number): void {
    // A request is already out. Asking again cannot make it arrive sooner, and
    // clearing the floor here leaves it cleared for whoever loads next -- an
    // ordinary poll would then fire immediately, which is the floor gone for a
    // caller that never asked to skip it.
    if (state.inFlight) {
      return;
    }
    const last = state.lastManualOverrideAt;
    if (last !== undefined && now - last < MANUAL_OVERRIDE_MIN_INTERVAL_MS) {
      return;
    }
    state.lastManualOverrideAt = now;
    state.nextRefreshAt = Math.max(now, state.refreshIssue?.retryAt ?? 0);
  }

  private startRefresh(
    state: AccountState,
    policy: ProviderUsagePolicy,
    now: number,
    read: LoadAccountsOptions["read"],
    onCommit?: LoadAccountsOptions["onCommit"],
    force?: boolean,
  ): Promise<void> | undefined {
    if (state.inFlight || now < state.nextRefreshAt) {
      return state.inFlight;
    }

    const epoch = state.epoch;
    const auth = state.auth;
    const previous = state.lastSuccessful;
    const context: UsageRefreshContext = {
      ...(previous ? { previous } : {}),
      ...(force ? { force: true } : {}),
    };
    state.nextRefreshAt = Math.max(state.nextRefreshAt, now + policy.minimumIntervalMs);
    let pending!: Promise<void>;
    pending = this.gate
      .run(auth.provider, async () => await read(auth, context))
      .then(
        async (snapshot) => {
          // An empty token returns before loading the provider plugin (load.ts),
          // so only a read that carried a token actually warmed that provider.
          if (auth.token.length > 0 && this.states.get(state.key) === state) {
            this.warmProviders.add(auth.provider);
          }
          const accepted = this.commitSnapshot(state, epoch, policy, now, snapshot);
          if (accepted && onCommit) {
            const patch = await Promise.resolve(onCommit(snapshot, auth, context)).catch(() => undefined);
            if (
              patch &&
              state.epoch === epoch &&
              this.states.get(state.key) === state &&
              state.lastSuccessful &&
              (patch.plan !== undefined || patch.planObservedAt !== undefined)
            ) {
              state.lastSuccessful = {
                ...state.lastSuccessful,
                ...(patch.plan !== undefined ? { plan: patch.plan } : {}),
                ...(patch.planObservedAt !== undefined ? { planObservedAt: patch.planObservedAt } : {}),
              };
            }
          }
        },
        (error: unknown) => this.commitThrownError(state, epoch, policy, now, error),
      )
      .finally(() => {
        if (state.inFlight === pending) {
          state.inFlight = undefined;
        }
      });
    state.inFlight = pending;
    return pending;
  }

  private commitSnapshot(
    state: AccountState,
    epoch: number,
    policy: ProviderUsagePolicy,
    now: number,
    snapshot: ProviderUsageSnapshot,
  ): boolean {
    if (state.epoch !== epoch || this.states.get(state.key) !== state) {
      return false;
    }
    const value = stripCoordinatorMetadata(snapshot);
    state.observedAt = now;
    state.lastObserved = value;
    state.invalidated = false;

    if (!value.error) {
      state.lastSuccessful = value;
      state.lastSuccessAt = now;
      state.refreshIssue = undefined;
      state.rateLimitFailures = 0;
      state.firstReadFailures = 0;
      state.nextRefreshAt = now + policy.normalIntervalMs;
      return true;
    }

    const refreshIssue = issueFromSnapshot(snapshot, now);
    state.refreshIssue = refreshIssue;
    if (isRateLimit(snapshot)) {
      state.rateLimitFailures += 1;
      const adaptiveBackoff = computeUsageRateLimitBackoffMs(policy, state.rateLimitFailures);
      state.nextRefreshAt = Math.max(now + adaptiveBackoff, refreshIssue.retryAt ?? 0);
    } else if (!state.lastSuccessful && state.firstReadFailures < FIRST_READ_FAST_RETRIES) {
      // Still waiting on the very first reading: come back soon rather than
      // leaving a freshly connected account blank for the whole floor. A
      // provider-supplied retryAt still wins, so this never overrides a
      // provider asking to be left alone.
      state.firstReadFailures += 1;
      state.nextRefreshAt = Math.max(now + FIRST_READ_RETRY_DELAY_MS, refreshIssue.retryAt ?? 0);
    } else {
      state.nextRefreshAt = Math.max(now + policy.minimumIntervalMs, refreshIssue.retryAt ?? 0);
    }
    return false;
  }

  private commitThrownError(
    state: AccountState,
    epoch: number,
    policy: ProviderUsagePolicy,
    now: number,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    const snapshot: ProviderUsageSnapshot = {
      ...placeholderSnapshot(state),
      error: message,
    };
    this.commitSnapshot(state, epoch, policy, now, snapshot);
  }

  private createGate(): ProviderConcurrencyGate {
    return new ProviderConcurrencyGate(
      (provider) =>
        this.providerConcurrency ?? PROVIDER_USAGE_POLICIES[provider]?.concurrency ?? DEFAULT_PROVIDER_CONCURRENCY,
    );
  }
}

export const providerUsageOrchestrator = new ProviderUsageOrchestrator();

export function clearSignedOutUsageHold(target: ProviderUsageInvalidationTarget, rereadIfHealthy = false): boolean {
  return providerUsageOrchestrator.clearSignedOutHold(target, rereadIfHealthy);
}
