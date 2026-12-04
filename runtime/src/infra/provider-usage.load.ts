import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { describeProviderIssue, presentProviderIssue } from "../agents/providers/provider-issue.js";
import { getRouterDerivedAccounts } from "../agents/providers/router-management-view.js";
import {
  type AdapterConnectionContext,
  getVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import { hasInFlightOAuthRefresh, hasTerminalOAuthRefreshEvidence } from "../canon/availability.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { guardRouterManagementFetch } from "../gateway/router-panel/management-hold.js";
import {
  resolveProviderUsageSnapshotWithPlugin,
  resolveRouterManagementUsageSnapshotWithPlugin,
} from "../plugins/provider-runtime.js";
import { resolveProviderUsageMetadataFromManifests } from "../plugins/providers.js";
import { resolveFetch } from "./fetch.js";
import { type ProviderAuth, resolveProviderAuths } from "./provider-usage.auth.js";
import { ProviderUsageOrchestrator, type ProviderUsageInvalidationTarget } from "./provider-usage.orchestrator.js";
import {
  DEFAULT_TIMEOUT_MS,
  ignoredErrors,
  listUsageProviders,
  resolveUsageProviderLabel,
} from "./provider-usage.shared.js";
import type { ProviderUsageSnapshot, UsageProviderId, UsageSummary } from "./provider-usage.types.js";
import { projectRouterDerivedUsage } from "./router-derived-usage.js";
import { withTimeout } from "./timeout.js";

type UsageSummaryOptions = {
  force?: boolean;
  now?: number;
  timeoutMs?: number;
  providers?: UsageProviderId[];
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
  if (!auth.profileId && !auth.account) {
    return usageKind && snapshot.usageKind !== usageKind ? { ...snapshot, usageKind } : snapshot;
  }
  return {
    ...snapshot,
    profileId: snapshot.profileId ?? auth.profileId,
    accountLabel: snapshot.accountLabel ?? auth.displayName ?? auth.account?.email ?? auth.account?.name,
    accountId: snapshot.accountId ?? auth.account?.accountId ?? auth.accountId,
    plan: snapshot.plan ?? auth.account?.planLabel ?? auth.account?.plan,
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
      ...(virtual.planHint ? { planHint: virtual.planHint } : {}),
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
  const router = params.auth.routerManagement;
  // A router's management key goes only to its bundled owner's own usage hook, never through the composed provider,
  // and through a fetch that holds a refused key (shared with the declaration read, `management-hold.ts`).
  const guard = router
    ? guardRouterManagementFetch({
        provider: params.auth.provider,
        managementKey: params.auth.token,
        fetchFn: params.fetchFn,
        now: () => params.now,
      })
    : undefined;
  const pluginSnapshot =
    router && guard
      ? await resolveRouterManagementUsageSnapshotWithPlugin({
          pluginId: router.pluginId,
          provider: params.auth.provider,
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
          context: {
            ...context,
            fetchFn: guard.fetchFn,
            routerRoot: router.routerRoot,
            routerManagementHeldUntil: guard.heldUntil,
            ...(router.account ? { routerAccount: router.account } : {}),
            now: () => params.now,
          },
        })
      : await resolveProviderUsageSnapshotWithPlugin({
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
}): Promise<ProviderUsageSnapshot> {
  return stampAccountIdentity(
    stampProviderIssue(await resolveProviderUsageSnapshotRaw(params), params.auth),
    params.auth,
  );
}

const providerUsageOrchestrator = new ProviderUsageOrchestrator();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function loadProviderUsageSummary(opts: UsageSummaryOptions = {}): Promise<UsageSummary> {
  const now = opts.now ?? Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const config = opts.config ?? loadConfig();
  const env = opts.env ?? process.env;
  const fetchFn = resolveFetch(opts.fetch);
  if (!fetchFn) {
    throw new Error("fetch is not available");
  }

  const resolvedAuths = await resolveProviderAuths({
    providers:
      opts.providers ??
      listUsageProviders({
        config,
        workspaceDir: opts.workspaceDir,
        env,
      }),
    auth: opts.auth,
    agentDir: opts.agentDir,
    config,
    env,
  });
  if (resolvedAuths.length === 0) {
    return { updatedAt: now, providers: [] };
  }

  // Stamp manifest-declared usageKind on every auth (including caller-supplied auths in tests)
  // so orchestrator placeholder snapshots, outer Timeouts, thrown reads and unsupported fallbacks keep it.
  // Per-profile derived router accounts are ordinary per-account snapshots, never `"router-accounts"` tiles.
  const auths = resolvedAuths.map((auth) => {
    if (auth.usageKind) {
      return auth;
    }
    const usageKind = resolveProviderUsageMetadataFromManifests({
      provider: auth.provider,
      config,
      workspaceDir: opts.workspaceDir,
      env,
    })?.usageKind;
    if (!usageKind || (usageKind === "router-accounts" && (auth.routerManagement?.account || auth.virtualAccount))) {
      return auth;
    }
    return { ...auth, usageKind };
  });

  const summary = await providerUsageOrchestrator.load({
    auths,
    now,
    force: opts.force,
    read: async (auth) => {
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
    auths.filter((auth) => auth.credentialType === "api_key" && auth.profileId).map((auth) => auth.profileId),
  );
  // Each account derived from an account behind a router gets its own snapshot from the router's one read (S2).
  const withDerived = withRouterDerivedUsage(summary.providers);
  const providers = withDerived.filter((entry) => {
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

  return { updatedAt: summary.updatedAt, providers };
}

function storedProfilesForRouterAccounts(): Record<string, unknown> | undefined {
  try {
    return ensureAuthProfileStore().profiles;
  } catch {
    // No store to check against: derive nothing rather than risk naming an account the operator made.
    return undefined;
  }
}

function withRouterDerivedUsage(snapshots: ProviderUsageSnapshot[]): ProviderUsageSnapshot[] {
  if (!snapshots.some((entry) => entry.usageKind === "router-accounts")) {
    return snapshots;
  }
  const storedProfiles = storedProfilesForRouterAccounts();
  if (!storedProfiles) {
    return snapshots;
  }
  // Any derived account that already owns a per-profile orchestrated snapshot keeps it without duplication.
  const orchestratedProfiles = new Set(
    snapshots.map((entry) => entry.profileId).filter((id): id is string => Boolean(id)),
  );
  return snapshots.flatMap((entry) => [
    entry,
    ...projectRouterDerivedUsage(
      entry,
      entry.usageKind === "router-accounts"
        ? getRouterDerivedAccounts(entry.provider, { storedProfiles }).filter(
            (account) => !orchestratedProfiles.has(account.profileId),
          )
        : [],
    ),
  ]);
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
  const held = providerUsageOrchestrator.peek(now);
  return { ...held, providers: withRouterDerivedUsage(held.providers) };
}

/** Mark matching usage state stale without bypassing its request floor or backoff. */
export function invalidateProviderUsageSummaryCache(target?: ProviderUsageInvalidationTarget): void {
  providerUsageOrchestrator.invalidate(target);
}

/** The latest held snapshot of every account read so far, starting no read (`ProviderUsageOrchestrator.peekSnapshots`). */
export function peekProviderUsageSnapshots(now = Date.now()): ProviderUsageSnapshot[] {
  return withRouterDerivedUsage(providerUsageOrchestrator.peekSnapshots(now));
}

/** Test isolation only. Production invalidation deliberately retains request deadlines. */
export function resetProviderUsageSummaryCacheForTests(): void {
  providerUsageOrchestrator.reset();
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
  return await load({ now, force: opts.force });
}
