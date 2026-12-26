import fs from "node:fs";
import path from "node:path";
import { isWithin } from "../canon/paths.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  DEFAULT_AGENT_ID,
  isValidAgentId,
  normalizeAgentId,
  parseAgentSessionKey,
  resolveAgentIdFromSessionKey,
} from "../routing/session-key.js";
import { resolveUserPath } from "../utils.js";
import type { ModelRef } from "./model-selection.js";
import { agentHasLocalResourcePrincipal } from "./policy/local-resource-principal.js";
import { deriveRoutingContextFromSessionKey, type RoutingContext } from "./routing/providers.js";
import {
  recommendationNotOffered,
  autoModelAfterRefusal,
  type AutoPickOrigin,
  fallbacksOfAutoPin,
  modelAfterRefusal,
  recommendedModelAfterRefusal,
  type ResolvedRoute,
  resolveRoute,
  resolveRouteFallbacksForTurn,
  withRoutePrimaryAhead,
} from "./routing/router.js";
import type { ResolvedPoolRef } from "./routing/session-pool-rule.js";
import { normalizeSkillFilter } from "./skills/filter.js";
import { resolveDefaultAgentWorkspaceDir } from "./workspace.js";
const log = createSubsystemLogger("agent-scope");

/** Strip null bytes from paths to prevent ENOTDIR errors. */
function stripNullBytes(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\0/g, "");
}

export { resolveAgentIdFromSessionKey };

type AgentEntry = NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number];

type ResolvedAgentConfig = {
  workspace?: string;
  agentDir?: string;
  model?: AgentEntry["model"];
  thinkingDefault?: AgentEntry["thinkingDefault"];
  reasoningDefault?: AgentEntry["reasoningDefault"];
  fastModeDefault?: AgentEntry["fastModeDefault"];
  skills?: AgentEntry["skills"];
  humanDelay?: AgentEntry["humanDelay"];
  sentry?: AgentEntry["sentry"];
  identity?: AgentEntry["identity"];
  groupChat?: AgentEntry["groupChat"];
  subagents?: AgentEntry["subagents"];
  outsideRelayTargets?: AgentEntry["outsideRelayTargets"];
  trustedRelayHooks?: AgentEntry["trustedRelayHooks"];
  sandbox?: AgentEntry["sandbox"];
  tools?: AgentEntry["tools"];
};

let defaultAgentWarned = false;

export function listAgentEntries(cfg: PlayerOneConfig): AgentEntry[] {
  const list = cfg.agents?.list;
  if (!Array.isArray(list)) {
    return [];
  }
  return list.filter((entry): entry is AgentEntry => Boolean(entry && typeof entry === "object"));
}

function listCanonicalAgentEntries(cfg: PlayerOneConfig): AgentEntry[] {
  return listAgentEntries(cfg).filter((entry) => {
    const rawId = entry?.id;
    return isValidAgentId(rawId) && rawId === normalizeAgentId(rawId);
  });
}

/**
 * True when this configuration registers no agents of its own, so the only id
 * the platform answers with is its bootstrap `main`.
 *
 * Named rather than re-tested at each caller because the bootstrap id is the
 * one agent that exists with NO entry to read, and a caller that wants to know
 * something about an entry (its execution kind, say) has to tell that case
 * apart from an id it simply cannot describe. Re-deriving the condition is how
 * the two quietly merge.
 */
export function isBootstrapAgentRegistration(cfg: PlayerOneConfig): boolean {
  const configuredList = cfg.agents?.list;
  return configuredList === undefined || (Array.isArray(configuredList) && configuredList.length === 0);
}

export function listAgentIds(cfg: PlayerOneConfig): string[] {
  if (isBootstrapAgentRegistration(cfg)) {
    return [DEFAULT_AGENT_ID];
  }
  const agents = listCanonicalAgentEntries(cfg);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of agents) {
    const id = entry.id;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * True only for an agent in the composed runtime registration projection.
 *
 * Per-agent `agent.json` files are the persistence authority; config loading
 * composes them into `agents.list`, and every runtime admission path must use
 * that projection rather than treating a session key, Project link, profile,
 * or workspace directory as proof that an agent exists. An empty legacy
 * configuration retains the platform's bootstrap `main` registration.
 */
export function isRegisteredAgentId(cfg: PlayerOneConfig, agentId: string): boolean {
  if (!isValidAgentId(agentId)) {
    return false;
  }
  return listAgentIds(cfg).includes(normalizeAgentId(agentId));
}

/**
 * The agent this instance falls back to.
 *
 * Imported (`a2a`) agents are filtered out first, and that filter is the whole
 * point rather than a tidy-up: this resolver is the fallback for every path
 * that has no better answer, so an entry marked `default` that happens to be
 * somebody else's agent would make a remote agent the instance's idea of
 * itself. Nothing stops an operator marking one default by hand, and the
 * failure would be silent and everywhere.
 */
export function resolveDefaultAgentId(cfg: PlayerOneConfig): string {
  const agents = listCanonicalAgentEntries(cfg).filter((agent) => {
    const id = agent?.id?.trim();
    return !id || agentHasLocalResourcePrincipal(id);
  });
  if (agents.length === 0) {
    return DEFAULT_AGENT_ID;
  }
  const defaults = agents.filter((agent) => agent?.default);
  if (defaults.length > 1 && !defaultAgentWarned) {
    defaultAgentWarned = true;
    log.warn("Multiple agents marked default=true; using the first entry as default.");
  }
  const chosen = (defaults[0] ?? agents[0])?.id?.trim();
  return normalizeAgentId(chosen || DEFAULT_AGENT_ID);
}

export function resolveSessionAgentIds(params: { sessionKey?: string; config?: PlayerOneConfig; agentId?: string }): {
  defaultAgentId: string;
  sessionAgentId: string;
} {
  const defaultAgentId = resolveDefaultAgentId(params.config ?? {});
  const explicitAgentIdRaw = typeof params.agentId === "string" ? params.agentId.trim().toLowerCase() : "";
  const explicitAgentId = explicitAgentIdRaw ? normalizeAgentId(explicitAgentIdRaw) : null;
  const sessionKey = params.sessionKey?.trim();
  const normalizedSessionKey = sessionKey ? sessionKey.toLowerCase() : undefined;
  const parsed = normalizedSessionKey ? parseAgentSessionKey(normalizedSessionKey) : null;
  const sessionAgentId = explicitAgentId ?? (parsed?.agentId ? normalizeAgentId(parsed.agentId) : defaultAgentId);
  return { defaultAgentId, sessionAgentId };
}

export function resolveSessionAgentId(params: { sessionKey?: string; config?: PlayerOneConfig }): string {
  return resolveSessionAgentIds(params).sessionAgentId;
}

function resolveAgentEntry(cfg: PlayerOneConfig, agentId: string): AgentEntry | undefined {
  const id = normalizeAgentId(agentId);
  return listCanonicalAgentEntries(cfg).find((entry) => entry.id === id);
}

export function resolveAgentConfig(cfg: PlayerOneConfig, agentId: string): ResolvedAgentConfig | undefined {
  const id = normalizeAgentId(agentId);
  const entry = resolveAgentEntry(cfg, id);
  if (!entry) {
    return undefined;
  }
  return {
    workspace: typeof entry.workspace === "string" ? entry.workspace : undefined,
    agentDir: typeof entry.agentDir === "string" ? entry.agentDir : undefined,
    model:
      typeof entry.model === "string" || (entry.model && typeof entry.model === "object") ? entry.model : undefined,
    thinkingDefault: entry.thinkingDefault,
    reasoningDefault: entry.reasoningDefault,
    fastModeDefault: entry.fastModeDefault,
    skills: Array.isArray(entry.skills) ? entry.skills : undefined,
    humanDelay: entry.humanDelay,
    sentry: entry.sentry,
    identity: entry.identity,
    groupChat: entry.groupChat,
    subagents: typeof entry.subagents === "object" && entry.subagents ? entry.subagents : undefined,
    outsideRelayTargets: Array.isArray(entry.outsideRelayTargets) ? entry.outsideRelayTargets : undefined,
    trustedRelayHooks: Array.isArray(entry.trustedRelayHooks) ? entry.trustedRelayHooks : undefined,
    sandbox: entry.sandbox,
    tools: entry.tools,
  };
}

export function resolveAgentSkillsFilter(cfg: PlayerOneConfig, agentId: string): string[] | undefined {
  return normalizeSkillFilter(resolveAgentConfig(cfg, agentId)?.skills);
}

// Model choice is owned by the Model Router (src/agents/routing/) -- the
// helpers below are compat accessors over resolveRoute so existing callers
// (status displays, cron, auto-reply) share one resolution path. The legacy
// config keys (agents.defaults.model / agents.list[].model) are deprecated and
// unread; the boot migration moves them into the routing store.

/** Primary from a rule scoped to this agent (undefined when only default/platform routing applies). */
export function resolveAgentExplicitModelPrimary(cfg: PlayerOneConfig, agentId: string): string | undefined {
  const route = resolveRoute({ cfg, context: { agentId: normalizeAgentId(agentId) } });
  return route.source === "rule" ? `${route.primary.provider}/${route.primary.model}` : undefined;
}

export function resolveAgentEffectiveModelPrimary(cfg: PlayerOneConfig, agentId: string): string | undefined {
  const route = resolveRoute({ cfg, context: { agentId: normalizeAgentId(agentId) } });
  return route.source === "platform" || !route.primary ? undefined : `${route.primary.provider}/${route.primary.model}`;
}

// Backward-compatible alias. Prefer explicit/effective helpers at new call sites.
export function resolveAgentModelPrimary(cfg: PlayerOneConfig, agentId: string): string | undefined {
  return resolveAgentExplicitModelPrimary(cfg, agentId);
}

/** Fallback chain from a rule scoped to this agent (undefined when no rule matched). */
export function resolveAgentModelFallbacksOverride(cfg: PlayerOneConfig, agentId: string): string[] | undefined {
  const route = resolveRoute({ cfg, context: { agentId: normalizeAgentId(agentId) } });
  return route.source === "rule" ? route.fallbacks : undefined;
}

export function resolveFallbackAgentId(params: { agentId?: string | null; sessionKey?: string | null }): string {
  const explicitAgentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
  if (explicitAgentId) {
    return normalizeAgentId(explicitAgentId);
  }
  return resolveAgentIdFromSessionKey(params.sessionKey);
}

/**
 * Routed fallback chain for a run (rules + default + per-chat all considered).
 * Always defined when cfg is present, so runWithModelFallback never falls back
 * to reading the deprecated config keys.
 */
export function resolveRunModelFallbacksOverride(params: {
  cfg: PlayerOneConfig | undefined;
  agentId?: string | null;
  sessionKey?: string | null;
  provider?: string;
  model?: string;
  primaryAllowedProfileIds?: readonly string[];
  resolvedPool?: ResolvedPoolRef;
  poolId?: string;
  /**
   * The chosen first model runs as a program here and this turn may not start it (`agents/cli-owner-turn.ts`): the
   * route's own first model goes ahead of the fallbacks (`withRoutePrimaryAhead`).
   */
  primaryRefusedForTurn?: boolean;
  /** The channel and surface the run's own route was read for: no session key says them. */
  routedAs?: RunModelChoice["routedAs"];
  /** How Auto came to the pin the run is on, when it is on one: the rule it chose from says what follows. */
  pickedByAuto?: AutoPickOrigin;
}): string[] | undefined {
  if (!params.cfg) {
    return undefined;
  }
  // Derive the FULL routing context (taskKind/scope/surface/...) from the session
  // key, exactly as the live dispatch does (commands/agent.ts). Without it this
  // check resolves against an incomplete context (no taskKind), so a job worker --
  // whose key derives taskKind="job" -- would miss the operator's task=job rule,
  // land on the no-fallback default chain, and report "no fallbacks". That made the
  // run treat a transient overload as unrecoverable (surface_error) instead of
  // failing over to the rule's fallback models.
  const context = runRoutingContext(params);
  const ofPin = fallbacksOfAutoPin({
    cfg: params.cfg,
    context,
    origin: params.pickedByAuto,
    primaryProvider: params.provider,
    primaryModel: params.model,
    primaryAllowedProfileIds: params.primaryAllowedProfileIds,
  });
  if (ofPin) {
    return ofPin;
  }
  const route = resolveRoute({ cfg: params.cfg, context });
  const fallbacks =
    resolveRouteFallbacksForTurn({
      route,
      primaryProvider: params.provider,
      primaryModel: params.model,
      primaryAllowedProfileIds: params.primaryAllowedProfileIds,
    }) ?? route.fallbacks;
  return params.primaryRefusedForTurn === true
    ? withRoutePrimaryAhead(fallbacks, route, params.provider, params.model)
    : fallbacks;
}

/** The model the operator set for a run's channel or for heartbeats. */
export type ConfiguredRunModel = {
  /**
   * What it means when it is written as a name such as `opus`: the provider's next model may then answer for it, and
   * the run may already be on that one. Absent for an exact id, which is their choice, as a pick is.
   */
  named?: ModelRef;
};

/** Who chose a message's model, and the channel its route was read for: what its run and its side question go by. */
export type RunModelChoice = {
  /** The message is on the chat's own pin, or its parent chat's. */
  pickedModel?: boolean;
  /** How Auto came to that pin, when Auto chose it. */
  pickedByAuto?: AutoPickOrigin;
  configuredModel?: ConfiguredRunModel;
  /** What no session key says. Without it a rule for the message's channel, surface or project isn't seen. */
  routedAs?: Pick<RoutingContext, "messageChannel" | "surface" | "projectId" | "chatAccount">;
};

/**
 * For a run on a model nobody chose by its exact id: reads its provider's next model once that one is refused.
 * Undefined when a rule, a saved default or a person names the run's model. The route is the one
 * `resolveRunModelFallbacksOverride` reads.
 */
export function resolveNextRecommendedModel(
  params: RunModelScope & RunModelChoice,
): ReturnType<typeof recommendedModelAfterRefusal> {
  if (!params.cfg) {
    return undefined;
  }
  // A pin comes before a channel's model, as it does when the message's model is chosen.
  if (params.configuredModel && !params.pickedModel) {
    return params.configuredModel.named
      ? modelAfterRefusal({
          cfg: params.cfg,
          poolId: params.resolvedPool?.poolId ?? params.poolId,
          chatAccount: params.routedAs?.chatAccount,
          ref: { provider: params.provider, model: params.model },
        })
      : undefined;
  }
  const query = recommendationQuery(params);
  if (params.pickedModel) {
    return params.pickedByAuto
      ? autoModelAfterRefusal({
          ...query,
          poolId: params.resolvedPool?.poolId ?? params.poolId,
          origin: params.pickedByAuto,
        })
      : undefined;
  }
  return recommendedModelAfterRefusal(query);
}

/** The recommended model a run's model answers for, when its connection doesn't offer it (`recommendationNotOffered`). */
export function resolveRecommendationNotOffered(
  params: RunModelScope & Pick<RunModelChoice, "routedAs">,
): ReturnType<typeof recommendationNotOffered> {
  return params.cfg ? recommendationNotOffered(recommendationQuery(params)) : undefined;
}

type RunModelScope = {
  cfg: PlayerOneConfig | undefined;
  agentId?: string | null;
  sessionKey?: string | null;
  provider: string;
  model: string;
  resolvedPool?: ResolvedPoolRef;
  poolId?: string;
};

type RunRouteScope = Omit<RunModelScope, "provider" | "model"> & Pick<RunModelChoice, "routedAs">;

/** The context a run's route is read in, as its message's was. */
function runRoutingContext(params: RunRouteScope): RoutingContext {
  const poolId = params.poolId?.trim();
  const { resolvedPool } = params;
  return {
    ...deriveRoutingContextFromSessionKey(params.sessionKey ?? undefined),
    ...params.routedAs,
    agentId: resolveFallbackAgentId({ agentId: params.agentId, sessionKey: params.sessionKey }),
    sessionId: params.sessionKey ?? undefined,
    ...(resolvedPool
      ? // A rule on the pool reads the one the chat itself carries.
        { resolvedPool, ...(resolvedPool.source.startsWith("session_") ? { poolId: resolvedPool.poolId } : {}) }
      : poolId
        ? { poolId }
        : {}),
  };
}

/** The route of a run as it is now. */
export function resolveRunRoute(params: RunRouteScope & { cfg: PlayerOneConfig }): ResolvedRoute {
  return resolveRoute({ cfg: params.cfg, context: runRoutingContext(params) });
}

function recommendationQuery(
  params: RunModelScope & Pick<RunModelChoice, "routedAs">,
): Parameters<typeof recommendedModelAfterRefusal>[0] {
  return {
    cfg: params.cfg,
    context: runRoutingContext(params),
    ref: { provider: params.provider, model: params.model },
  };
}

/**
 * The full model chain a run would walk, primary first, as "provider/model"
 * strings. The same resolution as `resolveRunModelFallbacksOverride` -- the
 * routing context is derived from the session key exactly as live dispatch
 * derives it -- so a caller asking "can this chain serve a turn?" is asking
 * about the chain the turn would actually use, not a reconstruction of it.
 *
 * Added for the orchestrator's chain-scoped capacity question (#505): a job
 * whose whole chain is cooled down must be held on its OWN chain, not on
 * whether some unrelated provider on the instance still has a free account.
 */
export function resolveRunModelChain(params: {
  cfg: PlayerOneConfig | undefined;
  agentId?: string | null;
  sessionKey?: string | null;
}): string[] {
  if (!params.cfg) {
    return [];
  }
  const derived = deriveRoutingContextFromSessionKey(params.sessionKey ?? undefined);
  const route = resolveRoute({
    cfg: params.cfg,
    context: {
      ...derived,
      agentId: resolveFallbackAgentId({ agentId: params.agentId, sessionKey: params.sessionKey }),
      sessionId: params.sessionKey ?? undefined,
    },
  });
  const primary = route.primary ? `${route.primary.provider}/${route.primary.model}` : null;
  const chain = primary ? [primary, ...route.fallbacks] : [...route.fallbacks];
  return [...new Set(chain)];
}

export function hasConfiguredModelFallbacks(params: {
  cfg: PlayerOneConfig | undefined;
  agentId?: string | null;
  sessionKey?: string | null;
}): boolean {
  return (resolveRunModelFallbacksOverride(params) ?? []).length > 0;
}

/**
 * THIS RESOLVER DOES NOT REFUSE, AND THE REASON IS THE BOOT.
 *
 * It is a path function, and the boot sweeps it over every registered agent --
 * the secrets reloader does, among others. Refusing an imported agent here
 * therefore does not deny a resource; it throws inside a startup sweep and the
 * gateway does not come up. Tried in chunk D on the review's F8 and reverted
 * with the two-instance test that caught it: `Gateway failed to start: ...
 * agent "alpha-alpha-general" runs on another instance and has no directory
 * here`.
 *
 * The denial belongs where a path is HANDED OVER, which is where it is:
 * `registry/agent-workspace.ts` asserts, and the workspace, memory, vault,
 * tool-policy, skills, media and context boundaries each answer the principal
 * before anything is resolved on their behalf. A sweep asking for a path is not
 * an agent asking for a resource.
 */
export function resolveAgentWorkspaceDir(cfg: PlayerOneConfig, agentId: string) {
  const id = normalizeAgentId(agentId);
  const configured = resolveAgentConfig(cfg, id)?.workspace?.trim();
  if (configured) {
    return stripNullBytes(resolveUserPath(configured));
  }
  const defaultAgentId = resolveDefaultAgentId(cfg);
  if (id === defaultAgentId) {
    const fallback = cfg.agents?.defaults?.workspace?.trim();
    if (fallback) {
      return stripNullBytes(resolveUserPath(fallback));
    }
    return stripNullBytes(resolveDefaultAgentWorkspaceDir(process.env));
  }
  const stateDir = resolveStateDir(process.env);
  return stripNullBytes(path.join(stateDir, `workspace-${id}`));
}

function normalizePathForComparison(input: string): string {
  const resolved = path.resolve(stripNullBytes(resolveUserPath(input)));
  let normalized = resolved;
  // Prefer realpath when available to normalize aliases/symlinks (for example /tmp -> /private/tmp)
  // and canonical path case without forcing case-folding on case-sensitive macOS volumes.
  try {
    normalized = fs.realpathSync.native(resolved);
  } catch {
    // Keep lexical path for non-existent directories.
  }
  if (process.platform === "win32") {
    return normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Through the canon API: the root is the agent's workspace as the resolver
 * answers it (config `agents[].workspace`, the default workspace dir, or
 * `<stateDir>/workspace-<id>`), and the candidate is a workspace path handed in
 * by a caller. The realpath fallback this file used to hand-roll is the API's
 * third step now, and it still degrades to lexical when the directory is
 * absent.
 */
function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
  return isWithin(rootPath, candidatePath);
}

export function resolveAgentIdsByWorkspacePath(cfg: PlayerOneConfig, workspacePath: string): string[] {
  const normalizedWorkspacePath = normalizePathForComparison(workspacePath);
  const ids = listAgentIds(cfg);
  const matches: Array<{ id: string; workspaceDir: string; order: number }> = [];

  for (let index = 0; index < ids.length; index += 1) {
    const id = ids[index];
    const workspaceDir = normalizePathForComparison(resolveAgentWorkspaceDir(cfg, id));
    if (!isPathWithinRoot(normalizedWorkspacePath, workspaceDir)) {
      continue;
    }
    matches.push({ id, workspaceDir, order: index });
  }

  matches.sort((left, right) => {
    const workspaceLengthDelta = right.workspaceDir.length - left.workspaceDir.length;
    if (workspaceLengthDelta !== 0) {
      return workspaceLengthDelta;
    }
    return left.order - right.order;
  });

  return matches.map((entry) => entry.id);
}

export function resolveAgentIdByWorkspacePath(cfg: PlayerOneConfig, workspacePath: string): string | undefined {
  return resolveAgentIdsByWorkspacePath(cfg, workspacePath)[0];
}

export function resolveAgentDir(cfg: PlayerOneConfig, agentId: string, env: NodeJS.ProcessEnv = process.env) {
  const id = normalizeAgentId(agentId);
  const configured = resolveAgentConfig(cfg, id)?.agentDir?.trim();
  if (configured) {
    return resolveUserPath(configured, env);
  }
  const root = resolveStateDir(env);
  return path.join(root, "agents", id, "agent");
}
