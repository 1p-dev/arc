import {
  syncProfilePaidExtraFromUsageSnapshot,
  syncVirtualAccountPlanFromUsageSnapshot,
} from "../agents/auth-profiles/paid-extra.js";
import {
  refreshDirectAccountPlanFromUsageSnapshot,
  resetDirectAccountPlanRefreshStateForTests,
} from "../agents/auth-profiles/usage-plan-sync.js";
import { describeProviderIssue, presentProviderIssue } from "../agents/providers/provider-issue.js";
import {
  type AdapterConnectionContext,
  getVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import { hasInFlightOAuthRefresh, hasTerminalOAuthRefreshEvidence } from "../canon/availability.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { guardRouterManagementFetch } from "../gateway/router-panel/management-hold.js";
import { resolveProviderUsageSnapshotWithPlugin } from "../plugins/provider-runtime.js";
import { resolveProviderUsageMetadataFromManifests } from "../plugins/providers.js";
import { resolveFetch } from "./fetch.js";
import { type ProviderAuth, resolveProviderAuths } from "./provider-usage.auth.js";
import {
  refreshLimitResets,
  requestLimitResetsRead,
  rereadLimitResets,
  resetHeldLimitResetsForTests,
  withHeldLimitResets,
} from "./provider-usage.limit-reset-reads.js";
import {
  providerUsageOrchestrator,
  type ProviderUsageInvalidationTarget,
  type UsageRefreshContext,
} from "./provider-usage.orchestrator.js";
import {
  DEFAULT_TIMEOUT_MS,
  ignoredErrors,
  listUsageProviders,
  PLAN_REFRESH_MAX_AGE_MS,
  resolveUsageProviderLabel,
} from "./provider-usage.shared.js";
import type { ProviderUsageSnapshot, UsageProviderId, UsageSummary } from "./provider-usage.types.js";
import { withTimeout } from "./timeout.js";

type UsageSummaryOptions = {
  force?: boolean;
  /**
   * Await any refresh that is due and starts (or is already in flight) without
   * bypassing any floor, normal interval, rate-limit backoff, or Retry-After.
   */
  awaitRefresh?: boolean;
  /**
   * Use only an already-valid stored token: enforce the orchestrator's active
   * floor/backoff/Retry-After before resolving credentials, never refresh an
   * expired OAuth token, and skip accounts without a valid token.
   */
  noRefresh?: boolean;
  /** Skip the separate per-provider limit-reset read pass (e.g. Claude limit resets). */
  skipLimitResets?: boolean;
  now?: number;
  timeoutMs?: number;
  providers?: UsageProviderId[];
  /** Read this account alone. A provider whose usage is read as a whole, for no account in particular, still is. */
  profileId?: string;
  auth?: ProviderAuth[];
  agentDir?: string;
  workspaceDir?: string;
  config?: PlayerOneConfig;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
};

/**
 * Carry the per-account identity from the resolved auth onto the snapshot so
 * two same-provider snapshots are distinguishable downstream. The fetchers
 * themselves stay account-agnostic; identity is stamped here, AFTER the fetch,
 * for both the plugin and fallback paths.
 */
function stampAccountIdentity(snapshot: ProviderUsageSnapshot, auth: ProviderAuth): ProviderUsageSnapshot {
  const usageKind = snapshot.usageKind ?? auth.usageKind;
  const viaLabel = snapshot.viaLabel ?? auth.viaLabel;
  const viaRef = snapshot.viaRef ?? auth.virtualAccount?.via.ref;
  if (!auth.profileId && !auth.account) {
    return usageKind && snapshot.usageKind !== usageKind
      ? { ...snapshot, usageKind, ...(viaLabel ? { viaLabel } : {}), ...(viaRef ? { viaRef } : {}) }
      : (viaLabel && snapshot.viaLabel !== viaLabel) || (viaRef && snapshot.viaRef !== viaRef)
        ? { ...snapshot, ...(viaLabel ? { viaLabel } : {}), ...(viaRef ? { viaRef } : {}) }
        : snapshot;
  }
  const fallbackPlan = auth.account?.planLabel ?? auth.account?.plan;
  const plan = snapshot.plan ?? fallbackPlan;
  const planObservedAt = snapshot.plan ? snapshot.planObservedAt : plan ? auth.account?.fetchedAt : undefined;
  return {
    ...snapshot,
    profileId: snapshot.profileId ?? auth.profileId,
    accountLabel: snapshot.accountLabel ?? auth.displayName ?? auth.account?.email ?? auth.account?.name,
    ...(viaLabel ? { viaLabel } : {}),
    ...(viaRef ? { viaRef } : {}),
    accountId: snapshot.accountId ?? auth.account?.accountId ?? auth.accountId,
    plan,
    ...(planObservedAt !== undefined ? { planObservedAt } : {}),
    ...(usageKind ? { usageKind } : {}),
  };
}

function stampProviderIssue(snapshot: ProviderUsageSnapshot, auth: ProviderAuth): ProviderUsageSnapshot {
  if (!snapshot.error?.trim()) {
    return snapshot;
  }
  if (snapshot.issue) {
    return snapshot;
  }
  // A stored key read on its own carries a profileId too (B-5b), so its explicit type wins over the inference.
  const credentialType = auth.credentialType === "api_key" || !auth.profileId ? "api_key" : "oauth";
  const issue =
    snapshot.error === "Signed out"
      ? presentProviderIssue({
          provider: auth.provider,
          reason: "auth",
          credentialType,
        })
      : describeProviderIssue({
          provider: auth.provider,
          credentialType,
          error: snapshot.error,
        });
  return { ...snapshot, issue };
}

async function resolveProviderUsageSnapshotRaw(params: {
  auth: ProviderAuth;
  config: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
  agentDir?: string;
  workspaceDir?: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
  now: number;
  refreshContext?: UsageRefreshContext;
}): Promise<ProviderUsageSnapshot> {
  // A connected account whose token couldn't be resolved has an empty token --
  // render a chip, don't hit the network. "Signed out" is a VERDICT and must
  // be earned (#499): terminal refresh evidence for an oauth chain, or an
  // expired session credential (no refresh chain exists for it, so expiry IS
  // terminal). A bare auth-classified resolution failure proves only that one
  // resolution failed, and NO issue at all proves even less -- absence of
  // information must not render the strongest claim. The live case: a
  // server-invalidated access token with a fully live refresh chain read
  // "Signed out" for 38 minutes while one refresh would have healed it.
  if (!params.auth.token) {
    const issue = params.auth.resolutionIssue;
    const refresh = params.auth.refreshFailure;
    const signedOut =
      hasTerminalOAuthRefreshEvidence(refresh) ||
      (params.auth.credentialType === "token" && issue?.reason === "session_expired");
    const error = signedOut
      ? "Signed out"
      : hasInFlightOAuthRefresh(refresh)
        ? "Refreshing sign-in"
        : (issue?.detail ?? issue?.title ?? "Sign-in unavailable");
    return {
      provider: params.auth.provider,
      displayName: resolveUsageProviderLabel(params.auth.provider, {
        config: params.config,
        workspaceDir: params.workspaceDir,
        env: params.env,
      }),
      windows: [],
      error,
      ...(issue ? { issue } : {}),
    };
  }
  const virtual = params.auth.virtualAccount;
  if (virtual) {
    const adapter = getVirtualAccountAdapter(virtual.via.adapter);
    if (!adapter) {
      return {
        provider: params.auth.provider,
        displayName: resolveUsageProviderLabel(params.auth.provider, {
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
        }),
        windows: [],
        error: "Unsupported provider",
      };
    }
    // Every management call passes through `guardRouterManagementFetch` so a bad management key
    // is held immediately with zero retries (CLIProxyAPI 5-strike IP ban guard).
    const virtualGuard = guardRouterManagementFetch({
      provider: virtual.connectionProviderId,
      managementKey: params.auth.token,
      fetchFn: params.fetchFn,
      now: () => params.now,
    });
    const storedFetchedAt = params.auth.account?.fetchedAt;
    const backstopKey = `${params.auth.profileId ?? ""}\0${virtual.via.ref}`;
    const lastBackstopAttempt = recentVirtualPlanBackstopAttempts.get(backstopKey);
    const planStaleForDailyBackstop =
      typeof storedFetchedAt === "number" &&
      Number.isFinite(storedFetchedAt) &&
      storedFetchedAt > 0 &&
      params.now - storedFetchedAt >= PLAN_REFRESH_MAX_AGE_MS &&
      (lastBackstopAttempt === undefined || params.now - lastBackstopAttempt >= PLAN_REFRESH_MAX_AGE_MS);
    const forcePlanRefresh = Boolean(params.refreshContext?.force || planStaleForDailyBackstop);
    if (forcePlanRefresh) {
      recentVirtualPlanBackstopAttempts.set(backstopKey, params.now);
    }
    const conn: AdapterConnectionContext = {
      connectionProfileId: virtual.via.connectionProfileId,
      providerId: virtual.connectionProviderId,
      baseUrl: virtual.baseUrl,
      managementRoot: virtual.routerRoot,
      managementToken: params.auth.token, // secret-scan-ok: parent router management key (never client key)
      managementFetch: virtualGuard.fetchFn,
      managementHeldUntil: virtualGuard.heldUntil,
      fetchFn: params.fetchFn,
      timeoutMs: params.timeoutMs,
      now: () => params.now,
      operatorScoped: false,
      upstreamProvider: virtual.upstreamProvider,
      accountKind: virtual.accountKind,
      ...(virtual.planHint ? { planHint: virtual.planHint } : {}),
      ...(forcePlanRefresh ? { forcePlanRefresh: true } : {}),
    };
    return await adapter.fetchAccountUsage(conn, virtual.via);
  }
  const context = {
    config: params.config,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    env: params.env,
    provider: params.auth.provider,
    token: params.auth.token, // secret-scan-ok: usage credential passed to the plugin hook
    accountId: params.auth.accountId,
    timeoutMs: params.timeoutMs,
    fetchFn: params.fetchFn,
  };
  const pluginSnapshot = await resolveProviderUsageSnapshotWithPlugin({
    provider: params.auth.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
    context,
  });
  if (pluginSnapshot) {
    return pluginSnapshot;
  }
  return {
    provider: params.auth.provider,
    displayName: resolveUsageProviderLabel(params.auth.provider, {
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    }),
    windows: [],
    error: "Unsupported provider",
  };
}

async function fetchProviderUsageSnapshot(params: {
  auth: ProviderAuth;
  config: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
  agentDir?: string;
  workspaceDir?: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
  now: number;
  refreshContext?: UsageRefreshContext;
}): Promise<ProviderUsageSnapshot> {
  return stampAccountIdentity(
    stampProviderIssue(await resolveProviderUsageSnapshotRaw(params), params.auth),
    params.auth,
  );
}

const recentVirtualPlanBackstopAttempts = new Map<string, number>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function loadProviderUsageSummary(opts: UsageSummaryOptions = {}): Promise<UsageSummary> {
  const now = opts.now ?? Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = resolveFetch(opts.fetch);
  if (!fetchFn) {
    throw new Error("fetch is not available");
  }

  // Enforce active orchestrator floors, backoffs, Retry-After, and in-flight
  // reads before resolving credentials so a refused read never touches Vault or
  // OAuth refresh and a rotated token never resets a 429 backoff.
  if (opts.noRefresh && !opts.force && opts.profileId) {
    const held = providerUsageOrchestrator.peekBlockedProfile(opts.profileId, now);
    if (held) {
      return {
        updatedAt: held.lastSuccessAt ?? held.observedAt ?? now,
        providers: [held],
      };
    }
  }

  const config = opts.config ?? loadConfig();
  const env = opts.env ?? process.env;

  const providerAuths = await resolveProviderAuths({
    providers:
      opts.providers ??
      listUsageProviders({
        config,
        workspaceDir: opts.workspaceDir,
        env,
      }),
    ...(opts.profileId ? { profileId: opts.profileId } : {}),
    ...(opts.noRefresh ? { readOnly: true } : {}),
    auth: opts.auth,
    agentDir: opts.agentDir,
    config,
    env,
  });
  const resolvedAuths = opts.profileId
    ? providerAuths.filter((auth) => !auth.profileId || auth.profileId === opts.profileId)
    : providerAuths;
  const usableAuths = opts.noRefresh
    ? resolvedAuths.filter(
        (auth) => auth.token.length > 0 && !auth.readSkip && (!opts.profileId || auth.profileId === opts.profileId),
      )
    : resolvedAuths;
  if (usableAuths.length === 0) {
    return { updatedAt: now, providers: [] };
  }

  // Stamp manifest-declared usageKind on every auth (including caller-supplied auths in tests)
  // so orchestrator placeholder snapshots, outer Timeouts, thrown reads and unsupported fallbacks keep it.
  // Per-profile derived router accounts are ordinary per-account snapshots, never `"router-accounts"` tiles.
  const auths = usableAuths.map((auth) => {
    if (auth.usageKind) {
      return auth;
    }
    const usageKind = resolveProviderUsageMetadataFromManifests({
      provider: auth.provider,
      config,
      workspaceDir: opts.workspaceDir,
      env,
    })?.usageKind;
    if (!usageKind) {
      return auth;
    }
    return { ...auth, usageKind };
  });

  const summary = await providerUsageOrchestrator.load({
    auths,
    now,
    force: opts.force,
    awaitRefresh: opts.awaitRefresh,
    onCommit: async (snapshot, auth, refreshContext) => {
      if (!snapshot.profileId || snapshot.error || snapshot.refreshIssue || snapshot.stale === true) {
        return;
      }
      const accountId = auth.account?.accountId ?? auth.accountId ?? snapshot.accountId;
      const expectedIdentity = {
        provider: auth.provider,
        isVirtual: Boolean(auth.virtualAccount),
        ...(auth.virtualAccount?.via.ref ? { viaRef: auth.virtualAccount.via.ref } : {}),
        ...(accountId ? { accountId } : {}),
      };
      if (snapshot.extraUsage) {
        await syncProfilePaidExtraFromUsageSnapshot({
          snapshot,
          agentDir: opts.agentDir,
          expectedIdentity,
        }).catch(() => {});
      }
      if (auth.virtualAccount) {
        await syncVirtualAccountPlanFromUsageSnapshot({
          snapshot,
          agentDir: opts.agentDir,
          expectedIdentity,
          now,
        }).catch(() => {});
        return;
      }
      return await refreshDirectAccountPlanFromUsageSnapshot({
        snapshot,
        auth,
        context: refreshContext,
        now,
        agentDir: opts.agentDir,
        fetchFn,
      }).catch(() => undefined);
    },
    read: async (auth, refreshContext) => {
      const displayName = resolveUsageProviderLabel(auth.provider, {
        config,
        workspaceDir: opts.workspaceDir,
        env,
      });
      const timeoutSnapshot = stampAccountIdentity(
        stampProviderIssue(
          {
            provider: auth.provider,
            displayName,
            windows: [],
            error: "Timeout",
          },
          auth,
        ),
        auth,
      );
      // Stop waiting a second past the provider's own request deadlines. Only this
      // outer deadline reads as "Timeout"; a request that timed out keeps its message.
      let outer: AbortSignal | undefined;
      try {
        return await withTimeout(
          (signal) => {
            outer = signal;
            return fetchProviderUsageSnapshot({
              auth,
              config,
              env,
              agentDir: opts.agentDir,
              workspaceDir: opts.workspaceDir,
              timeoutMs,
              fetchFn,
              now,
              refreshContext,
            });
          },
          { timeoutMs: timeoutMs + 1000, label: `${auth.provider} usage read` },
        );
      } catch (error) {
        if (outer?.aborted && error === outer.reason) {
          return timeoutSnapshot;
        }
        return stampAccountIdentity(
          stampProviderIssue(
            {
              provider: auth.provider,
              displayName,
              windows: [],
              error: errorMessage(error),
            },
            auth,
          ),
          auth,
        );
      }
    },
  });
  // A stored key read on its own (B-5b) is held to the unscoped rule below: before it carried a profileId, a key whose
  // read ended in an ignored error showed nothing, and it still shows nothing.
  const keyProfiles = new Set(
    auths
      .filter((auth) => auth.credentialType === "api_key" && !auth.virtualAccount && auth.profileId)
      .map((auth) => auth.profileId),
  );
  const providers = summary.providers.filter((entry) => {
    // Account-scoped chips (those carrying a profileId) always render, even with
    // no live usage / an ignored error, so a connected but cooled or signed-out
    // account stays visible to the operator.
    if (entry.profileId && !keyProfiles.has(entry.profileId)) {
      return true;
    }
    if (entry.windows.length > 0) {
      return true;
    }
    if (!entry.error) {
      return true;
    }
    return !ignoredErrors.has(entry.error);
  });

  if (opts.skipLimitResets) {
    return { updatedAt: summary.updatedAt, providers };
  }

  // Apart from the usage read above and after it, so nothing about resets can delay or change it.
  await refreshLimitResets({ auths, fetchFn, now });
  return { updatedAt: summary.updatedAt, providers: providers.map(withHeldLimitResets) };
}

/**
 * The usage held now, with no read and no wait: for a caller that must not
 * block on a first read (a cold read compiles provider plugins synchronously).
 * `warmProviders` are those a finished load has covered.
 */
export function peekProviderUsageSummary(now = Date.now()): {
  warmProviders: UsageProviderId[];
  providers: ProviderUsageSnapshot[];
} {
  const { warmProviders, providers } = providerUsageOrchestrator.peek(now);
  return { warmProviders, providers: providers.map(withHeldLimitResets) };
}

/** Mark matching usage state stale without bypassing its request floor or backoff. */
export function invalidateProviderUsageSummaryCache(target?: ProviderUsageInvalidationTarget): void {
  providerUsageOrchestrator.invalidate(target);
}

/** Make the next load read this account's usage and resets anew, past Arc's own floors: a reset was tried on it. */
export function rereadUsageAfterLimitReset(profileId: string, used: boolean): void {
  providerUsageOrchestrator.requestReread({ profileId });
  rereadLimitResets(profileId, used);
}

/** The latest held snapshot of every account read so far, starting no read (`ProviderUsageOrchestrator.peekSnapshots`). */
export function peekProviderUsageSnapshots(now = Date.now()): ProviderUsageSnapshot[] {
  return providerUsageOrchestrator.peekSnapshots(now).map(withHeldLimitResets);
}

/** Test isolation only. Production invalidation deliberately retains request deadlines. */
export function resetProviderUsageSummaryCacheForTests(): void {
  providerUsageOrchestrator.reset();
  recentVirtualPlanBackstopAttempts.clear();
  resetHeldLimitResetsForTests();
  resetDirectAccountPlanRefreshStateForTests();
}

export async function loadProviderUsageSummaryCached(
  opts: {
    force?: boolean;
    now?: number;
    /** Injection seam for tests; defaults to the real loader. */
    load?: (params: { now: number; force?: boolean }) => Promise<UsageSummary>;
  } = {},
): Promise<UsageSummary> {
  const now = opts.now ?? Date.now();
  const load = opts.load ?? loadProviderUsageSummary;
  if (opts.force) {
    requestLimitResetsRead();
  }
  return await load({ now, force: opts.force });
}
