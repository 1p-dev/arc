/**
 * The per-agent tool-allowlist reader: THE answer to "is tool X available to
 * agent Y", owned by the runtime.
 *
 * One reader, used by BOTH `tools_load` (the load-time
 * `unavailable_for_agent` check) and the dispatch-time failure classifier
 * (`not-found.ts`, via the before_message_write hook), so the two paths can
 * never disagree about whether a tool is policy-denied. Plugin code that has
 * not moved yet reaches it through `player-one/plugin-sdk/player-one-tool-visibility`.
 *
 * The allowlist is the agent's resolved `tools.allow` + `tools.alsoAllow`
 * (minus `deny`) from 1p.json, plus the permanent runtime-tool floor for
 * ordinary agents, plus the operator-tool grant (operator-tool-grant.ts): the
 * named tools an operator package's code registered, for the roles it names.
 * This does NOT otherwise expand the Player One `profile`: a
 * profile-only tool is not seen here. That matches what progressive disclosure
 * can load: a tool must be in allow/alsoAllow (a tool group) to be loadable, not
 * merely in a profile.
 *
 * Returns null only when a readable config has no policy for the agent
 * (unmanaged agents are unclamped). Config read/parse failures fail closed so
 * an unavailable policy authority can never be mistaken for an unrestricted
 * agent.
 */

import { agentRuntimeGrantsLocalResourcePrincipal } from "../../../canon/agent-execution-kind.js";
import { resolveEffectiveSandboxBlock } from "../../../canon/agent-local-resource-principal.js";
import { isSamePath, resolvePlayerOneConfigPath } from "../../../canon/paths.js";
import { TOOLS_LOAD_NAME } from "../../../canon/tools-load-call.js";
import {
  configSourceCacheKey,
  getConfigSourcesGeneration,
  onConfigCommitted,
} from "../../../config/config-source-key.js";
import { readConfigSourceForProjection } from "../../../config/io.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import {
  agentHasLocalResourcePrincipal,
  warmAgentLocalResourcePrincipalCache,
} from "../../policy/local-resource-principal.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../../policy/system-agents.js";
import { isEffectiveSandboxActive } from "../../sandbox/sandboxed-agents.js";
import { currentToolNames } from "../../tool-policy-shared.js";
import { operatorToolsGrantedTo } from "./operator-tool-grant.js";
import { holdsTeammateSendInstead, TEAMMATE_TOOL_NAME } from "./teammate-tools.js";
import type { AgentToolPolicy } from "./visibility.js";

const OPERATOR_NOTIFY_TOOL_NAME = "operator_notify";

/**
 * Caller-supplied eligibility callback deciding whether an unreadable settings
 * file may fall back to the last good in-memory tool policy. Omitting it (the
 * default for every bare caller) always fails closed.
 */
export type AllowlistReadOptions = {
  allowLastGood?: () => boolean;
};

export const SETTINGS_UNREADABLE_WARNING_LINE =
  "Arc can't read its settings, so it is using the last good ones. Ask me to repair them.";

type ConfigShape = {
  agents?: {
    defaults?: {
      sandbox?: unknown;
    };
    list?: Array<{
      id?: string;
      runtime?: { type?: unknown } | null;
      sandbox?: unknown;
      tools?: AgentToolPolicy;
    }>;
  };
};

type AgentEntry = NonNullable<NonNullable<ConfigShape["agents"]>["list"]>[number];

type LastGoodSnapshot = {
  config: ConfigShape;
  generation: number;
};

type AllowlistCacheState = {
  configCache: { key: string; config: ConfigShape } | null;
  lastGoodConfig?: LastGoodSnapshot | null;
};

/** The stored per-agent policy shape, one owner: `visibility.ts` (the plugin's
 *  structural twin was deleted with its reader). Re-exported here because the
 *  reader's own callers name it. */
export type { AgentToolPolicy } from "./visibility.js";

function agentEntryFromConfig(config: ConfigShape | null, agentId: string): AgentEntry | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) {
    return null;
  }
  return list.find((agent) => agent?.id === agentId) ?? null;
}

export function toolPolicyFromConfig(config: ConfigShape | null, agentId: string): AgentToolPolicy | null {
  const entry = agentEntryFromConfig(config, agentId);
  return entry ? (entry.tools ?? null) : { deny: ["*"] };
}

/**
 * THE OWNER of "which tools survive any policy". This set is folded into the
 * allowlist that tools_load, tools_search, the not-found classifier and the
 * visibility tiers all consume, so a name here reaches the agent; a name only
 * in the visibility predicates is advertised and then refused by the loader,
 * which is how operator_notify stayed blocked on the live re-run of #339 after
 * the first two fixes (the runtime rule in
 * runtime/src/agents/required-runtime-tools.ts and the visibility floor were
 * both right, and this reader was the layer the loader asked). The floor
 * predicates in `visibility.ts` decide the same thing for advertisement;
 * change both or neither -- platform-tests/unit/required-runtime-floor.test.ts and
 * tools-visibility-policy-floor.test.ts fail if they diverge.
 */
function requiredOrdinaryRuntimeTools(entry: AgentEntry, tools: AgentToolPolicy, defaultSandbox: unknown): Set<string> {
  const agentId = entry.id;
  if (
    !agentId ||
    agentId === PASSTHROUGH_AGENT_ID ||
    agentId === ENGRAM_AGENT_ID ||
    isEffectiveSandboxActive(entry, defaultSandbox)
  ) {
    return new Set();
  }

  // operator_notify: the one-way route to the operator that an exclusive
  // public/support allowlist must not be able to remove (#339). Sandboxed
  // agents do not have it at all (operator ruling, 2026-10-20), which is why
  // the sandbox check above returns before this.
  const required = new Set([TOOLS_LOAD_NAME, OPERATOR_NOTIFY_TOOL_NAME]);
  // `tools.allow` is an exclusive public/support policy. It always needs the
  // loader so its explicit surface remains reachable, but team chat stays out
  // unless the operator deliberately included it. Profile-backed policies use
  // the ordinary trusted-agent floor and always retain teammate, but for one
  // that holds `teammate_send` in its place (teammate-tools.ts).
  if ((!Array.isArray(tools.allow) || tools.allow.includes(TEAMMATE_TOOL_NAME)) && !holdsTeammateSendInstead(tools)) {
    required.add(TEAMMATE_TOOL_NAME);
  }
  return required;
}

/** Resolve an agent's allowlist (allow + alsoAllow, minus deny) from a composed config.
 *  Exported for unit tests (drive it with resolveTools(group) output) so the reader's
 *  ACTUAL output -- what tools_load / tools_search / the classifier consume -- is pinned,
 *  including the invariant that main (profile:"full") is NOT treated as unclamped (which
 *  would over-grant the coordinator-only plugin tools). Operator package tools keep that
 *  true: they are a named grant, each name claimed by the package that registered it,
 *  not a widening of the profile. */
export function allowlistFromConfig(config: ConfigShape | null, agentId: string): Set<string> | null {
  // An imported agent has no tool surface here at all. An empty set is the
  // enforcement ceiling, not the absence of a policy: null would mean "no
  // policy for this agent", which the callers read as unclamped.
  if (!agentHasLocalResourcePrincipal(agentId)) {
    return new Set();
  }
  const entry = agentEntryFromConfig(config, agentId);
  if (!entry || !agentRuntimeGrantsLocalResourcePrincipal(entry.runtime)) {
    return new Set();
  }
  const tools = entry.tools;
  if (!tools) {
    return null;
  }
  // An entry under another spelling of a tool (`judge` for `decide`) means the
  // tool by its name, in both lists: a rename must never widen a deny.
  const explicitAllow = currentToolNames(
    [...(tools.allow ?? []), ...(tools.alsoAllow ?? [])].filter((t): t is string => typeof t === "string"),
  );
  const deny = new Set(currentToolNames((tools.deny ?? []).filter((t): t is string => typeof t === "string")));
  // `deny: ["*"]` is an explicit deny-all contract. Returning null here
  // would mean "no ceiling" to every allowlist consumer and silently expose
  // plugin tools for a relay-style agent whose id is not literally passthrough.
  if (deny.has("*")) {
    return new Set();
  }
  const required = requiredOrdinaryRuntimeTools(entry, tools, config?.agents?.defaults?.sandbox);
  // The operator grant joins before `deny`, so a tenant's per-agent deny still
  // removes an operator tool; unlike the floor it is not protected from it.
  const allow = new Set([...explicitAllow, ...required, ...operatorToolsGrantedTo(entry)]);
  // A configured exclusive empty allowlist is a real closed policy. Only a
  // readable config with no policy at all is represented by null.
  if (allow.size === 0) {
    return Array.isArray(tools.allow) ? new Set() : null;
  }
  return new Set([...allow].filter((tool) => required.has(tool) || !deny.has(tool)));
}

/**
 * Async reader (used by tools_load, which already runs in an async tool body).
 * Unreadable or invalid config means the policy authority is unavailable, so
 * fail closed with an empty allowlist. Null remains reserved for a readable
 * config with no policy for this agent.
 */
export async function readAgentToolAllowlist(
  agentId: string,
  opts?: AllowlistReadOptions,
): Promise<Set<string> | null> {
  return (await readAgentToolAllowlistDetailed(agentId, opts)).allowlist;
}

export type AgentToolAllowlistRead = {
  /** The enforcement ceiling. Null is a readable config with no policy. */
  allowlist: Set<string> | null;
  /**
   * Whether the policy authority could be read at all. An empty allowlist means
   * "grants nothing" either way, but only a readable config makes that a real
   * decision by the operator rather than an absent answer.
   */
  policyAvailable: boolean;
};

/**
 * As `readAgentToolAllowlist`, but reports whether the ceiling came from a
 * readable config. Enforcement still fails closed on an unreadable one; the
 * distinction exists so a caller explaining itself to an agent can say the
 * policy could not be read instead of asserting the agent lacks a tool.
 */
export async function readAgentToolAllowlistDetailed(
  agentId: string,
  opts?: AllowlistReadOptions,
): Promise<AgentToolAllowlistRead> {
  const state = cacheSlot();
  try {
    const p = resolvePlayerOneConfigPath();
    const key = configSourceCacheKey(p);
    const generation = getConfigSourcesGeneration();
    const config = readComposedConfig(p);
    if (key !== null) {
      state.configCache = { key, config };
    }
    state.lastGoodConfig = { config, generation };
    return {
      allowlist: allowlistFromConfig(config, agentId),
      policyAvailable: true,
    };
  } catch {
    state.configCache = null;
    const lastGood = state.lastGoodConfig ?? null;
    if (lastGood && canUseLastGoodConfig(lastGood, agentId, opts)) {
      return {
        allowlist: allowlistFromConfig(lastGood.config, agentId),
        policyAvailable: true,
      };
    }
    return { allowlist: new Set(), policyAvailable: false };
  }
}

/**
 * The config as the runtime reads it: JSON5 for a hand-edited file, `$include`s
 * resolved, the per-agent files composed into `agents.list`
 * (`readConfigSourceForProjection`, the agent registry's reader too). A strict
 * `JSON.parse` here read a 1p.json the runtime accepts, one with a comment in
 * it, as unreadable, and so gave every agent an empty allowlist. Throws when
 * the file cannot be read or parsed.
 */
function readComposedConfig(configPath: string): ConfigShape {
  return readConfigSourceForProjection(configPath) as ConfigShape;
}

// ── Synchronous reader (the turn's tools phase and before_message_write) ────
// runBeforeMessageWrite is SYNCHRONOUS: it ignores a Promise return (runtime
// src/plugins/hooks.ts), and the tools phase of every turn reads the allowlist
// here too (turn-visibility.ts). We cache the composed config so a hot loop
// reads + parses it at most once per config change, not once per call.
//
// The key is `configSourceCacheKey`, not 1p.json's mtime: the composed roster
// also comes from `<state>/agents/<id>/agent.json`, and creating an agent
// leaves 1p.json untouched. Keyed on the mtime alone, an agent created on a
// running gateway was missing from this cache, read as an empty allowlist, and
// its turns went out with no tool filter at all: every tool its policy allows,
// in full, nothing deferred, until a restart (mai, 2026-11-10).
//
// ONE cache per process: the plugin loader evaluates this module a second time
// behind the seam, and a module-scoped `let` would let one graph serve a config
// the other has already re-read (allowlist.plugin-graph-singleton.test.ts
// proves the two share this). Resolved lazily on first use, never at module
// evaluation.

const ALLOWLIST_CACHE_KEY = Symbol.for("player-one.tool-policy.allowlist-config-cache");

function cacheSlot(): AllowlistCacheState {
  const state = resolveGlobalSingleton<AllowlistCacheState>(ALLOWLIST_CACHE_KEY, () => ({
    configCache: null,
    lastGoodConfig: null,
  }));
  onConfigCommitted(ALLOWLIST_CACHE_KEY, (committedPath, committed, generation, options) => {
    const configPath = resolvePlayerOneConfigPath();
    if (!isSamePath(committedPath, configPath)) {
      return;
    }
    if (!options.seedWhenCold && !state.lastGoodConfig) {
      return;
    }
    if (configSourceCacheKey(configPath) === null) {
      return;
    }
    state.configCache = null;
    state.lastGoodConfig = { config: committed as ConfigShape, generation };
  });
  return state;
}

function entryPermitsLastGoodFallback(config: ConfigShape, agentId: string): boolean {
  const entry = agentEntryFromConfig(config, agentId);
  if (!entry || !agentRuntimeGrantsLocalResourcePrincipal(entry.runtime)) {
    return false;
  }
  const defaultSandbox = config.agents?.defaults?.sandbox;
  if (!isEffectiveSandboxActive(entry, defaultSandbox)) {
    return true;
  }
  const effective = resolveEffectiveSandboxBlock(entry.sandbox, defaultSandbox);
  const mode = effective && typeof effective === "object" ? (effective as { mode?: unknown }).mode : undefined;
  return typeof mode === "string" && mode.trim() === "non-main";
}

function canUseLastGoodConfig(
  lastGood: LastGoodSnapshot,
  agentId: string,
  opts: AllowlistReadOptions | undefined,
): boolean {
  if (!opts?.allowLastGood) {
    return false;
  }
  if (lastGood.generation !== getConfigSourcesGeneration()) {
    return false;
  }
  if (!entryPermitsLastGoodFallback(lastGood.config, agentId)) {
    return false;
  }
  return opts.allowLastGood() === true;
}

function loadComposedConfigSyncWithStatus(): {
  config: ConfigShape | null;
  lastGood: LastGoodSnapshot | null;
  stale: boolean;
} {
  const state = cacheSlot();
  try {
    const p = resolvePlayerOneConfigPath();
    const key = configSourceCacheKey(p);
    if (key === null) {
      // The config cannot be statted: drop the fresh entry so a restored file
      // always re-reads, while preserving lastGoodConfig for eligible turns.
      state.configCache = null;
      return { config: null, lastGood: state.lastGoodConfig ?? null, stale: true };
    }
    const generation = getConfigSourcesGeneration();
    if (!state.configCache || state.configCache.key !== key) {
      const config = readComposedConfig(p);
      state.configCache = { key, config };
      state.lastGoodConfig = { config, generation };
    } else if (!state.lastGoodConfig || state.lastGoodConfig.generation !== generation) {
      state.lastGoodConfig = { config: state.configCache.config, generation };
    }
    return { config: state.configCache.config, lastGood: state.lastGoodConfig ?? null, stale: false };
  } catch {
    state.configCache = null;
    return { config: null, lastGood: state.lastGoodConfig ?? null, stale: true };
  }
}

function resolveComposedConfigSync(agentId: string, opts?: AllowlistReadOptions): ConfigShape | null {
  const { config, lastGood } = loadComposedConfigSyncWithStatus();
  if (config) {
    return config;
  }
  if (lastGood && canUseLastGoodConfig(lastGood, agentId, opts)) {
    return lastGood.config;
  }
  return null;
}

/** Prime the in-memory last-good config and principal caches after a clean boot read. */
export function warmAgentToolAllowlistCache(): void {
  warmAgentLocalResourcePrincipalCache();
  loadComposedConfigSyncWithStatus();
}

/**
 * One-line warning for the operator's own agent in his own chat while the
 * settings file cannot be read and Arc is actually serving the last good read.
 * Returns an empty string on clean reads, when no usable last-good snapshot is
 * held, and for every other agent or chat.
 */
export function readSettingsUnreadableWarning(agentId: string, opts?: AllowlistReadOptions): string {
  const { stale, lastGood } = loadComposedConfigSyncWithStatus();
  if (!stale || !lastGood) {
    return "";
  }
  if (!canUseLastGoodConfig(lastGood, agentId, opts)) {
    return "";
  }
  return SETTINGS_UNREADABLE_WARNING_LINE;
}

/** Sync counterpart of readAgentToolAllowlist, cached on the config sources and fail-closed. */
export function readAgentToolAllowlistSync(agentId: string, opts?: AllowlistReadOptions): Set<string> | null {
  const config = resolveComposedConfigSync(agentId, opts);
  return config ? allowlistFromConfig(config, agentId) : new Set();
}

/** Policy shape used to distinguish trusted profile-backed agents from
 * exclusive public/support allowlists. An unavailable authority is represented
 * as deny-all so visibility cannot re-add protected tools around the closed
 * allowlist. */
export function readAgentToolPolicySync(agentId: string, opts?: AllowlistReadOptions): AgentToolPolicy | null {
  const config = resolveComposedConfigSync(agentId, opts);
  return config ? toolPolicyFromConfig(config, agentId) : { deny: ["*"] };
}

/** Test/diagnostic helper: drop the sync config cache. */
export function __clearAllowlistCache(): void {
  const state = cacheSlot();
  state.configCache = null;
  state.lastGoodConfig = null;
}
