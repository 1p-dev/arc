import { DEFAULT_CONTEXT_TOKENS } from "../agents/defaults.js";
import { hasPotentialConfiguredChannels } from "../channels/config-presence.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { shownChatFastMode } from "../config/sessions/chat-fast-mode.js";
import { resolveMainSessionKey } from "../config/sessions/main-session.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { readSessionStoreOverviewReadOnly, type SessionStoreReadOnlyOverview } from "../config/sessions/store-read.js";
import { resolveFreshSessionTotalTokens, type SessionEntry } from "../config/sessions/types.js";
import type { PlayerOneConfig } from "../config/types.js";
import { listGatewayAgentsBasic } from "../gateway/agent-list.js";
import { resolveSentrySummaryForAgent } from "../infra/sentry-summary.js";
import { peekSystemEvents } from "../infra/system-events.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { createLazyRuntimeSurface } from "../shared/lazy-runtime.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import type { HeartbeatStatus, SessionStatus, StatusSummary } from "./status.types.js";

let channelSummaryModulePromise: Promise<typeof import("../infra/channel-summary.js")> | undefined;
let linkChannelModulePromise: Promise<typeof import("./status.link-channel.js")> | undefined;
let configIoModulePromise: Promise<typeof import("../config/io.js")> | undefined;

function loadChannelSummaryModule() {
  channelSummaryModulePromise ??= import("../infra/channel-summary.js");
  return channelSummaryModulePromise;
}

function loadLinkChannelModule() {
  linkChannelModulePromise ??= import("./status.link-channel.js");
  return linkChannelModulePromise;
}

const loadStatusSummaryRuntimeModule = createLazyRuntimeSurface(
  () => import("./status.summary.runtime.js"),
  ({ statusSummaryRuntime }) => statusSummaryRuntime,
);

function loadConfigIoModule() {
  configIoModulePromise ??= import("../config/io.js");
  return configIoModulePromise;
}

/**
 * A configured `provider/model`. This summary stays off the catalogue readers,
 * so a bare id is not placed here: the caller falls back to the router's
 * default, which reads the catalogue itself.
 */
function parseStatusModelRef(raw: string): { provider: string; model: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    return null;
  }
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (!provider || !model) {
    return null;
  }
  return { provider, model };
}

function resolveConfiguredStatusModelRef(params: { cfg: PlayerOneConfig }):
  | {
      provider: string;
      model: string;
    }
  | undefined {
  const rawModel = resolveAgentModelPrimaryValue(params.cfg.agents?.defaults?.model) ?? "";
  if (rawModel) {
    const trimmed = rawModel.trim();
    const configuredModels = params.cfg.agents?.defaults?.models ?? {};
    if (!trimmed.includes("/")) {
      const aliasKey = trimmed.toLowerCase();
      for (const [modelKey, entry] of Object.entries(configuredModels)) {
        const aliasValue = (entry as { alias?: unknown } | undefined)?.alias;
        const alias = typeof aliasValue === "string" ? aliasValue.trim() : "";
        if (!alias || alias.toLowerCase() !== aliasKey) {
          continue;
        }
        const parsed = parseStatusModelRef(modelKey);
        if (parsed) {
          return parsed;
        }
      }
    }
    const parsed = parseStatusModelRef(trimmed);
    if (parsed) {
      return parsed;
    }
  }

  // Nothing configured names a model: the caller asks the router. (A guess at
  // "the first configured provider's first model" when anthropic was not
  // configured used to sit here, keyed on the parse default.)
  return undefined;
}

/**
 * The summary's default model: the configured one, else the router's default.
 * `routedDefault` is the summary's own memoised router read
 * (createStatusModelResolver), so the router runs once per summary.
 */
function resolveStatusDefaultModelRef(
  cfg: PlayerOneConfig,
  routedDefault: () => { provider: string; model: string } | undefined,
): { provider: string; model: string } | undefined {
  return resolveConfiguredStatusModelRef({ cfg }) ?? routedDefault();
}

/** Every agent's session store path, deduplicated, in roster order. */
function listStatusStorePaths(cfg: PlayerOneConfig, agents: ReadonlyArray<{ id: string }>): string[] {
  return Array.from(new Set(agents.map((agent) => resolveStorePath(cfg.session?.store, { agentId: agent.id }))));
}

function sumSessionCounts(paths: Iterable<string>, count: (storePath: string) => number): number {
  let total = 0;
  for (const storePath of paths) {
    total += count(storePath);
  }
  return total;
}

/**
 * The status summary's session count and default model, and nothing else.
 * `sessions.count` and `sessions.defaults.model` of getStatusSummary are
 * computed by the same helpers, so the two cannot disagree; this read skips
 * the channel summary, the heartbeats and the per-session rows (each row
 * resolves a model), which `instance.overview` never shows.
 */
export async function getStatusSessionTotals(options: { config?: PlayerOneConfig } = {}): Promise<{
  count: number;
  defaultModel: string | null;
}> {
  const { createStatusModelResolver } = await loadStatusSummaryRuntimeModule();
  const cfg = options.config ?? (await loadConfigIoModule()).loadConfig();
  const models = createStatusModelResolver(cfg);
  const defaultModel = resolveStatusDefaultModelRef(cfg, models.routedDefault)?.model ?? null;
  const paths = listStatusStorePaths(cfg, listGatewayAgentsBasic(cfg).agents);
  const count = sumSessionCounts(
    paths,
    (storePath) => readSessionStoreOverviewReadOnly(storePath, { recentLimit: 0 }).count,
  );
  return { count, defaultModel };
}

const buildFlags = (entry?: SessionEntry): string[] => {
  if (!entry) {
    return [];
  }
  const flags: string[] = [];
  const think = entry?.thinkingLevel;
  if (typeof think === "string" && think.length > 0) {
    flags.push(`think:${think}`);
  }
  const verbose = entry?.verboseLevel;
  if (typeof verbose === "string" && verbose.length > 0) {
    flags.push(`verbose:${verbose}`);
  }
  const fast = shownChatFastMode(entry);
  if (fast !== undefined) {
    flags.push(fast ? "fast" : "fast:off");
  }
  const reasoning = entry?.reasoningLevel;
  if (typeof reasoning === "string" && reasoning.length > 0) {
    flags.push(`reasoning:${reasoning}`);
  }
  const elevated = entry?.elevatedLevel;
  if (typeof elevated === "string" && elevated.length > 0) {
    flags.push(`elevated:${elevated}`);
  }
  if (entry?.systemSent) {
    flags.push("system");
  }
  if (entry?.abortedLastRun) {
    flags.push("aborted");
  }
  const sessionId = entry?.sessionId as unknown;
  if (typeof sessionId === "string" && sessionId.length > 0) {
    flags.push(`id:${sessionId}`);
  }
  return flags;
};

export function redactSensitiveStatusSummary(summary: StatusSummary): StatusSummary {
  return {
    ...summary,
    // Queued main-session system events carry raw cron, hook, and compaction text; keep only the count.
    queuedSystemEvents: [],
    queuedSystemEventCount: summary.queuedSystemEventCount ?? summary.queuedSystemEvents.length,
    sessions: {
      ...summary.sessions,
      paths: [],
      defaults: {
        model: null,
        contextTokens: null,
      },
      recent: [],
      byAgent: summary.sessions.byAgent.map((entry) => ({
        ...entry,
        path: "[redacted]",
        recent: [],
      })),
    },
  };
}

export async function getStatusSummary(
  options: {
    includeSensitive?: boolean;
    config?: PlayerOneConfig;
    sourceConfig?: PlayerOneConfig;
  } = {},
): Promise<StatusSummary> {
  const { includeSensitive = true } = options;
  const { classifySessionKey, createStatusModelResolver, resolveContextTokensForModel } =
    await loadStatusSummaryRuntimeModule();
  const cfg = options.config ?? (await loadConfigIoModule()).loadConfig();
  const needsChannelPlugins = hasPotentialConfiguredChannels(cfg);
  const linkContext = needsChannelPlugins
    ? await loadLinkChannelModule().then(({ resolveLinkChannelContext }) => resolveLinkChannelContext(cfg))
    : null;
  const agentList = listGatewayAgentsBasic(cfg);
  const heartbeatAgents: HeartbeatStatus[] = agentList.agents.map((agent) => {
    const summary = resolveSentrySummaryForAgent(cfg, agent.id);
    return {
      agentId: agent.id,
      enabled: summary.enabled,
      every: summary.every,
      everyMs: summary.everyMs,
    } satisfies HeartbeatStatus;
  });
  const channelSummary = needsChannelPlugins
    ? await loadChannelSummaryModule().then(({ buildChannelSummary }) =>
        buildChannelSummary(cfg, {
          colorize: true,
          includeAllowFrom: includeSensitive,
          sourceConfig: options.sourceConfig,
        }),
      )
    : [];
  const mainSessionKey = resolveMainSessionKey(cfg);
  const queuedSystemEvents = peekSystemEvents(mainSessionKey);

  // The configured model, else the router's default; none with no provider
  // connected.
  // One resolver for the whole summary: the router and the catalogue are read
  // once, not once per session row (see createStatusModelResolver).
  const models = createStatusModelResolver(cfg);
  const resolved = resolveStatusDefaultModelRef(cfg, models.routedDefault);
  const configModel = resolved?.model;
  const configContextTokens =
    resolveContextTokensForModel({
      cfg,
      provider: resolved?.provider,
      model: configModel,
      contextTokensCap: cfg.agents?.defaults?.contextTokens,
      fallbackContextTokens: DEFAULT_CONTEXT_TOKENS,
      // Keep `status`/`status --json` startup read-only. These summary lookups
      // should not kick off background provider discovery or plugin scans.
      allowAsyncLoad: false,
    }) ?? DEFAULT_CONTEXT_TOKENS;

  const now = Date.now();
  const overviewCache = new Map<string, SessionStoreReadOnlyOverview>();
  const loadOverview = (storePath: string): SessionStoreReadOnlyOverview => {
    const cached = overviewCache.get(storePath);
    if (cached) {
      return cached;
    }
    const overview = readSessionStoreOverviewReadOnly(storePath, { recentLimit: 10 });
    overviewCache.set(storePath, overview);
    return overview;
  };
  const buildSessionRows = (store: Record<string, SessionEntry | undefined>, opts: { agentIdOverride?: string } = {}) =>
    Object.entries(store)
      .filter(([key]) => key !== "global" && key !== "unknown")
      .map(([key, entry]) => {
        const updatedAt = entry?.updatedAt ?? null;
        const age = updatedAt ? now - updatedAt : null;
        const resolvedModel = models.resolveSessionModelRef(entry, opts.agentIdOverride);
        const model = resolvedModel.model ?? configModel;
        const contextTokens =
          resolveContextTokensForModel({
            cfg,
            provider: resolvedModel.provider,
            model,
            contextTokensOverride: entry?.contextTokens,
            fallbackContextTokens: configContextTokens ?? undefined,
            allowAsyncLoad: false,
          }) ?? null;
        const total = resolveFreshSessionTotalTokens(entry);
        const totalTokensFresh = typeof entry?.totalTokens === "number" ? entry?.totalTokensFresh !== false : false;
        const remaining = contextTokens != null && total !== undefined ? Math.max(0, contextTokens - total) : null;
        const pct =
          contextTokens && contextTokens > 0 && total !== undefined
            ? Math.min(999, Math.round((total / contextTokens) * 100))
            : null;
        const parsedAgentId = parseAgentSessionKey(key)?.agentId;
        const agentId = opts.agentIdOverride ?? parsedAgentId;

        return {
          agentId,
          key,
          kind: classifySessionKey(key, entry),
          sessionId: entry?.sessionId,
          updatedAt,
          age,
          thinkingLevel: entry?.thinkingLevel,
          fastMode: shownChatFastMode(entry),
          verboseLevel: entry?.verboseLevel,
          reasoningLevel: entry?.reasoningLevel,
          elevatedLevel: entry?.elevatedLevel,
          systemSent: entry?.systemSent,
          abortedLastRun: entry?.abortedLastRun,
          inputTokens: entry?.inputTokens,
          outputTokens: entry?.outputTokens,
          cacheRead: entry?.cacheRead,
          cacheWrite: entry?.cacheWrite,
          totalTokens: total ?? null,
          totalTokensFresh,
          remainingTokens: remaining,
          percentUsed: pct,
          model: model ?? null,
          contextTokens,
          flags: buildFlags(entry),
        } satisfies SessionStatus;
      })
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  const paths = listStatusStorePaths(cfg, agentList.agents);
  const byAgent = agentList.agents.map((agent) => {
    const storePath = resolveStorePath(cfg.session?.store, { agentId: agent.id });
    const overview = loadOverview(storePath);
    const recentSessions = buildSessionRows(overview.recent, { agentIdOverride: agent.id }).slice(0, 10);
    return {
      agentId: agent.id,
      path: storePath,
      count: overview.count,
      recent: recentSessions,
    };
  });

  const allRecentSessions = paths
    .flatMap((storePath) => buildSessionRows(loadOverview(storePath).recent))
    .toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const recent = allRecentSessions.slice(0, 10);
  const totalSessions = sumSessionCounts(paths, (storePath) => loadOverview(storePath).count);

  const summary: StatusSummary = {
    runtimeVersion: resolveRuntimeServiceVersion(process.env),
    linkChannel: linkContext
      ? {
          id: linkContext.plugin.id,
          label: linkContext.plugin.meta.label ?? "Channel",
          linked: linkContext.linked,
          authAgeMs: linkContext.authAgeMs,
        }
      : undefined,
    heartbeat: {
      defaultAgentId: agentList.defaultId,
      agents: heartbeatAgents,
    },
    channelSummary,
    queuedSystemEvents,
    queuedSystemEventCount: queuedSystemEvents.length,
    sessions: {
      paths,
      count: totalSessions,
      defaults: {
        model: configModel ?? null,
        contextTokens: configContextTokens ?? null,
      },
      recent,
      byAgent,
    },
  };
  return includeSensitive ? summary : redactSensitiveStatusSummary(summary);
}
