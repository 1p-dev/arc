import { describeProviderIssue, presentProviderIssue } from "../agents/providers/provider-issue.js";
import { hasInFlightOAuthRefresh, hasTerminalOAuthRefreshEvidence } from "../canon/availability.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { resolveProviderUsageSnapshotWithPlugin } from "../plugins/provider-runtime.js";
import { resolveFetch } from "./fetch.js";
import { type ProviderAuth, resolveProviderAuths } from "./provider-usage.auth.js";
import {
  fetchClaudeUsage,
  fetchCodexUsage,
  fetchGeminiUsage,
  fetchMinimaxUsage,
  fetchXaiUsage,
  fetchZaiUsage,
} from "./provider-usage.fetch.js";
import { buildUsageHttpErrorSnapshot } from "./provider-usage.fetch.shared.js";
import { ProviderUsageOrchestrator, type ProviderUsageInvalidationTarget } from "./provider-usage.orchestrator.js";
import { DEFAULT_TIMEOUT_MS, ignoredErrors, PROVIDER_LABELS, usageProviders } from "./provider-usage.shared.js";
import type { ProviderUsageSnapshot, UsageProviderId, UsageSummary } from "./provider-usage.types.js";
import { withTimeout } from "./timeout.js";

async function fetchCopilotUsageFallback(
  token: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  const res = await fetchFn("https://api.github.com/copilot_internal/user", {
    headers: {
      Authorization: `token ${token}`,
      "Editor-Version": "vscode/1.96.2",
      "User-Agent": "GitHubCopilotChat/0.26.7",
      "X-Github-Api-Version": "2025-04-01",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    return buildUsageHttpErrorSnapshot({
      provider: "github-copilot",
      status: res.status,
      response: res,
    });
  }
  const data = (await res.json()) as {
    quota_snapshots?: {
      premium_interactions?: { percent_remaining?: number | null };
      chat?: { percent_remaining?: number | null };
    };
    copilot_plan?: string;
  };
  const windows = [];
  const premiumRemaining = data.quota_snapshots?.premium_interactions?.percent_remaining;
  if (premiumRemaining !== undefined && premiumRemaining !== null) {
    windows.push({
      label: "Premium",
      usedPercent: Math.max(0, Math.min(100, 100 - premiumRemaining)),
    });
  }
  const chatRemaining = data.quota_snapshots?.chat?.percent_remaining;
  if (chatRemaining !== undefined && chatRemaining !== null) {
    windows.push({ label: "Chat", usedPercent: Math.max(0, Math.min(100, 100 - chatRemaining)) });
  }
  return {
    provider: "github-copilot",
    displayName: PROVIDER_LABELS["github-copilot"],
    windows,
    plan: data.copilot_plan,
  };
}

async function fetchProviderUsageSnapshotFallback(params: {
  auth: ProviderAuth;
  timeoutMs: number;
  fetchFn: typeof fetch;
}): Promise<ProviderUsageSnapshot> {
  switch (params.auth.provider) {
    case "anthropic":
      return await fetchClaudeUsage(params.auth.token, params.timeoutMs, params.fetchFn);
    case "github-copilot":
      return await fetchCopilotUsageFallback(params.auth.token, params.timeoutMs, params.fetchFn);
    case "google-gemini-cli":
      return await fetchGeminiUsage(params.auth.token, params.timeoutMs, params.fetchFn, "google-gemini-cli");
    case "openai-codex":
      return await fetchCodexUsage(params.auth.token, params.auth.accountId, params.timeoutMs, params.fetchFn);
    case "zai":
      return await fetchZaiUsage(params.auth.token, params.timeoutMs, params.fetchFn);
    case "minimax":
      return await fetchMinimaxUsage(params.auth.token, params.timeoutMs, params.fetchFn);
    case "xai":
      return await fetchXaiUsage(params.auth.token, params.timeoutMs, params.fetchFn);
    case "xiaomi":
      return {
        provider: "xiaomi",
        displayName: PROVIDER_LABELS.xiaomi,
        windows: [],
      };
    default:
      return {
        provider: params.auth.provider,
        displayName: PROVIDER_LABELS[params.auth.provider],
        windows: [],
        error: "Unsupported provider",
      };
  }
}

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
  if (!auth.profileId && !auth.account) {
    return snapshot;
  }
  return {
    ...snapshot,
    profileId: snapshot.profileId ?? auth.profileId,
    accountLabel: snapshot.accountLabel ?? auth.displayName ?? auth.account?.email ?? auth.account?.name,
    accountId: snapshot.accountId ?? auth.account?.accountId ?? auth.accountId,
    plan: snapshot.plan ?? auth.account?.planLabel ?? auth.account?.plan,
  };
}

function stampProviderIssue(snapshot: ProviderUsageSnapshot, auth: ProviderAuth): ProviderUsageSnapshot {
  if (!snapshot.error?.trim()) {
    return snapshot;
  }
  if (snapshot.issue) {
    return snapshot;
  }
  const credentialType = auth.profileId ? "oauth" : "api_key";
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
      displayName: PROVIDER_LABELS[params.auth.provider],
      windows: [],
      error,
      ...(issue ? { issue } : {}),
    };
  }
  const pluginSnapshot = await resolveProviderUsageSnapshotWithPlugin({
    provider: params.auth.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
    context: {
      config: params.config,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      env: params.env,
      provider: params.auth.provider,
      token: params.auth.token,
      accountId: params.auth.accountId,
      timeoutMs: params.timeoutMs,
      fetchFn: params.fetchFn,
    },
  });
  if (pluginSnapshot) {
    return pluginSnapshot;
  }
  return await fetchProviderUsageSnapshotFallback({
    auth: params.auth,
    timeoutMs: params.timeoutMs,
    fetchFn: params.fetchFn,
  });
}

async function fetchProviderUsageSnapshot(params: {
  auth: ProviderAuth;
  config: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
  agentDir?: string;
  workspaceDir?: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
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

  const auths = await resolveProviderAuths({
    providers: opts.providers ?? usageProviders,
    auth: opts.auth,
    agentDir: opts.agentDir,
    config,
    env,
  });
  if (auths.length === 0) {
    return { updatedAt: now, providers: [] };
  }

  const summary = await providerUsageOrchestrator.load({
    auths,
    now,
    force: opts.force,
    read: async (auth) => {
      const timeoutSnapshot = stampAccountIdentity(
        stampProviderIssue(
          {
            provider: auth.provider,
            displayName: PROVIDER_LABELS[auth.provider],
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
              displayName: PROVIDER_LABELS[auth.provider],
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
  const providers = summary.providers.filter((entry) => {
    // Account-scoped chips (those carrying a profileId) always render, even with
    // no live usage / an ignored error, so a connected but cooled or signed-out
    // account stays visible to the operator.
    if (entry.profileId) {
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

/**
 * The usage held now, with no read and no wait: for a caller that must not
 * block on a first read (a cold read compiles provider plugins synchronously).
 * `warmProviders` are those a finished load has covered.
 */
export function peekProviderUsageSummary(now = Date.now()): {
  warmProviders: UsageProviderId[];
  providers: ProviderUsageSnapshot[];
} {
  return providerUsageOrchestrator.peek(now);
}

/** Mark matching usage state stale without bypassing its request floor or backoff. */
export function invalidateProviderUsageSummaryCache(target?: ProviderUsageInvalidationTarget): void {
  providerUsageOrchestrator.invalidate(target);
}

/** The latest held snapshot of every account read so far, starting no read (`ProviderUsageOrchestrator.peekSnapshots`). */
export function peekProviderUsageSnapshots(now = Date.now()): ProviderUsageSnapshot[] {
  return providerUsageOrchestrator.peekSnapshots(now);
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
