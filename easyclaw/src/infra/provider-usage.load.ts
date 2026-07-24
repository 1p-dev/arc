import { describeProviderIssue, presentProviderIssue } from "../agents/providers/provider-issue.js";
import { loadConfig, type OpenClawConfig } from "../config/config.js";
import { resolveProviderUsageSnapshotWithPlugin } from "../plugins/provider-runtime.js";
import { resolveFetch } from "./fetch.js";
import { type ProviderAuth, resolveProviderAuths } from "./provider-usage.auth.js";
import {
  fetchClaudeUsage,
  fetchCodexUsage,
  fetchGeminiUsage,
  fetchMinimaxUsage,
  fetchZaiUsage,
} from "./provider-usage.fetch.js";
import {
  DEFAULT_TIMEOUT_MS,
  ignoredErrors,
  PROVIDER_LABELS,
  usageProviders,
  withTimeout,
} from "./provider-usage.shared.js";
import type {
  ProviderUsageSnapshot,
  UsageProviderId,
  UsageSummary,
} from "./provider-usage.types.js";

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
    return {
      provider: "github-copilot",
      displayName: PROVIDER_LABELS["github-copilot"],
      windows: [],
      error: `HTTP ${res.status}`,
    };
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
      return await fetchGeminiUsage(
        params.auth.token,
        params.timeoutMs,
        params.fetchFn,
        "google-gemini-cli",
      );
    case "openai-codex":
      return await fetchCodexUsage(
        params.auth.token,
        params.auth.accountId,
        params.timeoutMs,
        params.fetchFn,
      );
    case "zai":
      return await fetchZaiUsage(params.auth.token, params.timeoutMs, params.fetchFn);
    case "minimax":
      return await fetchMinimaxUsage(params.auth.token, params.timeoutMs, params.fetchFn);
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
  now?: number;
  timeoutMs?: number;
  providers?: UsageProviderId[];
  auth?: ProviderAuth[];
  agentDir?: string;
  workspaceDir?: string;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
};

/**
 * Carry the per-account identity from the resolved auth onto the snapshot so
 * two same-provider snapshots are distinguishable downstream. The fetchers
 * themselves stay account-agnostic; identity is stamped here, AFTER the fetch,
 * for both the plugin and fallback paths.
 */
function stampAccountIdentity(
  snapshot: ProviderUsageSnapshot,
  auth: ProviderAuth,
): ProviderUsageSnapshot {
  if (!auth.profileId && !auth.account) {
    return snapshot;
  }
  return {
    ...snapshot,
    profileId: snapshot.profileId ?? auth.profileId,
    accountLabel:
      snapshot.accountLabel ?? auth.displayName ?? auth.account?.email ?? auth.account?.name,
    accountId: snapshot.accountId ?? auth.account?.accountId ?? auth.accountId,
    plan: snapshot.plan ?? auth.account?.planLabel ?? auth.account?.plan,
  };
}

function stampProviderIssue(
  snapshot: ProviderUsageSnapshot,
  auth: ProviderAuth,
): ProviderUsageSnapshot {
  if (!snapshot.error?.trim()) {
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
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  agentDir?: string;
  workspaceDir?: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
}): Promise<ProviderUsageSnapshot> {
  // A connected account whose token couldn't be resolved (signed out / broken
  // refresh) has an empty token -- render a chip, don't hit the network.
  if (!params.auth.token) {
    return {
      provider: params.auth.provider,
      displayName: PROVIDER_LABELS[params.auth.provider],
      windows: [],
      error: "Signed out",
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
  config: OpenClawConfig;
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

export async function loadProviderUsageSummary(
  opts: UsageSummaryOptions = {},
): Promise<UsageSummary> {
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

  const tasks = auths.map((auth) =>
    withTimeout(
      fetchProviderUsageSnapshot({
        auth,
        config,
        env,
        agentDir: opts.agentDir,
        workspaceDir: opts.workspaceDir,
        timeoutMs,
        fetchFn,
      }),
      timeoutMs + 1000,
      stampAccountIdentity(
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
      ),
    ),
  );

  const snapshots = await Promise.all(tasks);
  const providers = snapshots.filter((entry) => {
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

  return { updatedAt: now, providers };
}

// --- Server-side usage cache -------------------------------------------------
// The provider usage endpoints (Anthropic / ChatGPT / ...) are rate-limit
// sensitive, and a single usage.status call now fans out to one API request PER
// connected account. Without a server cache, every client that polls
// usage.status (extra browser tabs, the menu bar, reconnect storms) would
// trigger a fresh N-account sweep. Cache the summary for a short TTL and dedupe
// concurrent loads so the upstream APIs are hit at most once per account per
// window, no matter how many callers poll. `force` bypasses the cache so a
// freshly connected/removed account refreshes immediately after a credential
// change (the UI passes it on its forced refresh).
const SERVER_USAGE_CACHE_TTL_MS = 60_000;

let cachedUsageSummary: { at: number; summary: UsageSummary } | null = null;
let inflightUsageSummary: Promise<UsageSummary> | null = null;
// Prevent a request started before credential or route invalidation from
// restoring its obsolete result after a replacement request has begun.
let usageCacheGeneration = 0;

/** Drop cached and in-flight state so the next load refetches changed provider inputs. */
export function invalidateProviderUsageSummaryCache(): void {
  usageCacheGeneration += 1;
  cachedUsageSummary = null;
  inflightUsageSummary = null;
}

export async function loadProviderUsageSummaryCached(
  opts: {
    force?: boolean;
    now?: number;
    /** Injection seam for tests; defaults to the real loader. */
    load?: (params: { now: number }) => Promise<UsageSummary>;
  } = {},
): Promise<UsageSummary> {
  const now = opts.now ?? Date.now();
  const load = opts.load ?? loadProviderUsageSummary;

  if (opts.force) {
    invalidateProviderUsageSummaryCache();
  } else {
    if (cachedUsageSummary && now - cachedUsageSummary.at < SERVER_USAGE_CACHE_TTL_MS) {
      return cachedUsageSummary.summary;
    }
    if (inflightUsageSummary) {
      return inflightUsageSummary;
    }
  }

  const generation = usageCacheGeneration;
  let loadPromise: Promise<UsageSummary>;
  try {
    loadPromise = Promise.resolve(load({ now }));
  } catch (error) {
    loadPromise = Promise.reject(error);
  }
  let pending!: Promise<UsageSummary>;
  pending = loadPromise
    .then((summary) => {
      if (generation === usageCacheGeneration) {
        cachedUsageSummary = { at: now, summary };
      }
      return summary;
    })
    .finally(() => {
      if (inflightUsageSummary === pending) {
        inflightUsageSummary = null;
      }
    });
  inflightUsageSummary = pending;
  return pending;
}
