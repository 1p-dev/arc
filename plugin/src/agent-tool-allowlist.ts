/**
 * Shared per-agent tool-allowlist reader + not-found classifier.
 *
 * Single source of truth for "is tool X available to agent Y", used by BOTH
 * `tools_load` (load-time `unavailable_for_agent` check) and the dispatch-time
 * failure classifier (`tool-not-found-tracker` via the before_message_write
 * hook). Keeping one reader means the two paths can never disagree about whether
 * a tool is policy-denied.
 *
 * The allowlist is the agent's resolved `tools.allow` + `tools.alsoAllow` (minus
 * `deny`) from openclaw.json. NOTE: this does NOT expand the EasyClaw `profile`
 * -- a profile-only tool is not seen here. That is intentional and matches what
 * the progressive-disclosure path can actually load: a tool must be in
 * allow/alsoAllow (a tool group) to be loadable, not merely in a profile.
 *
 * Returns null when the agent has no tool config (unmanaged agents are
 * unclamped) -- callers fail open (never classify as policy-denied on null).
 */

import { promises as fsp, readFileSync, statSync } from "node:fs";
import { composeAgentsIntoConfig } from "./config-write.js";
import { getTool, isOwnerOnlyTool } from "./tool-registry.js";
import { getConfigPath } from "./openclaw-paths.js";

type ConfigShape = {
  agents?: {
    list?: Array<{
      id?: string;
      tools?: { allow?: string[]; alsoAllow?: string[]; deny?: string[] };
    }>;
  };
};

/** Resolve an agent's allowlist (allow + alsoAllow, minus deny) from a composed config.
 *  Exported for unit tests (drive it with resolveTools(group) output) so the reader's
 *  ACTUAL output -- what tools_load / tools_search / the classifier consume -- is pinned,
 *  including the invariant that main (profile:"full") is NOT treated as unclamped (which
 *  would over-grant the coordinator-only plugin tools). */
export function allowlistFromConfig(config: ConfigShape | null, agentId: string): Set<string> | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return null;
  const tools = list.find((a) => a?.id === agentId)?.tools;
  if (!tools) return null;
  const allow = [...(tools.allow ?? []), ...(tools.alsoAllow ?? [])].filter(
    (t): t is string => typeof t === "string",
  );
  if (allow.length === 0) return null;
  const deny = new Set(tools.deny ?? []);
  return new Set(allow.filter((t) => !deny.has(t)));
}

/**
 * Async reader (used by tools_load, which already runs in an async tool body).
 * An unreadable config must never block tool loading -> returns null.
 */
export async function readAgentToolAllowlist(agentId: string): Promise<Set<string> | null> {
  try {
    const raw = await fsp.readFile(getConfigPath(), "utf-8");
    return allowlistFromConfig(composeAgentsIntoConfig(JSON.parse(raw)) as ConfigShape, agentId);
  } catch {
    return null;
  }
}

// ── Synchronous reader (for the before_message_write hook) ──────────────────
// runBeforeMessageWrite is SYNCHRONOUS: it ignores a Promise return (easyclaw
// src/plugins/hooks.ts). So the classifier on the failing-tool path must read
// synchronously. We cache the composed config by file mtime so a hot failing
// loop reads + parses the config at most once per config change, not once per
// iteration.

let configCache: { mtimeMs: number; config: ConfigShape } | null = null;

function loadComposedConfigSync(): ConfigShape | null {
  try {
    const p = getConfigPath();
    const mtimeMs = statSync(p).mtimeMs;
    if (!configCache || configCache.mtimeMs !== mtimeMs) {
      const raw = readFileSync(p, "utf-8");
      configCache = {
        mtimeMs,
        config: composeAgentsIntoConfig(JSON.parse(raw)) as ConfigShape,
      };
    }
    return configCache.config;
  } catch {
    return null;
  }
}

/** Sync counterpart of readAgentToolAllowlist, mtime-cached. Returns null on any error. */
export function readAgentToolAllowlistSync(agentId: string): Set<string> | null {
  return allowlistFromConfig(loadComposedConfigSync(), agentId);
}

/** Test/diagnostic helper: drop the sync config cache. */
export function __clearAllowlistCache(): void {
  configCache = null;
}

// ── Not-found classification ────────────────────────────────────────────────

/**
 * The "Tool X not found / is not available" message shape, in the two forms the
 * plugin's failure trackers need. Single plugin-side home so the literal isn't
 * copy-pasted across turn-failures.ts and tool-not-found-tracker.ts. (The
 * easyclaw circuit breaker keeps its own copy in tools/tool-error-context.ts —
 * the plugin bundle cannot import from easyclaw/src.)
 *
 * - CAPTURE form: anchored on a literal `Tool `, group 1 = the tool name. Used
 *   where the name has to be recovered to classify the failure.
 * - TEST form: quote-aware (`Tool \`x\` is not available`), word-boundary
 *   anchored, no capture. Used for a boolean "is this a not-found failure" check.
 */
export const TOOL_NOT_FOUND_CAPTURE_REGEX = /Tool\s+([A-Za-z0-9_:.-]+)\s+(?:not found|is not available)/i;
export const TOOL_NOT_FOUND_MESSAGE_REGEX =
  /\btool\s+["'`]?[A-Za-z0-9_:.-]+["'`]?\s+(?:not found|is not available)\b/i;

export type NotFoundCase = "unknown" | "not_loaded" | "policy_denied" | "owner_only";

export type NotFoundClassification = {
  notFoundCase: NotFoundCase;
  /**
   * True when this agent can widen its own tool policy (it holds `site_admin`,
   * i.e. it is the operator-facing agent). For a policy-denied tool the guidance
   * then tells it it MAY grant itself the tool rather than only "ask the
   * operator". For every other agent self-granting is the wrong move.
   */
  canSelfGrant: boolean;
};

/**
 * Classify a dispatch-time "Tool X not found" into the four cases the model
 * must handle differently. Synchronous (hook-safe), best-effort, fail-open.
 *
 * - allowlist excludes the tool       -> policy_denied (registered, role-gated)
 * - in role + registry, owner-only    -> owner_only (stripped for non-owner sender)
 * - allowlist null/includes it, registry has it -> not_loaded (loadable)
 * - registry lacks it                 -> unknown (wrong name / hallucination)
 *
 * A null allowlist (unmanaged agent / unreadable config) NEVER yields
 * policy_denied: it falls through to owner_only/not_loaded/unknown, so a config
 * miss degrades to today's behaviour rather than a wrong terminal stop.
 */
/**
 * Pure classification: decide the case from a resolved allowlist + registry
 * presence + owner-only status. Extracted from the IO so it is directly
 * unit-testable.
 *
 * Order matters: policy_denied (not even in the role) outranks owner_only (in
 * the role but owner-gated), which outranks not_loaded/unknown.
 */
export function classifyNotFoundFromAllowlist(params: {
  allowlist: Set<string> | null;
  toolName: string;
  registryHasTool: boolean;
  /** The tool is registry owner-only (dispatchable only in an owner session). */
  ownerOnly?: boolean;
}): NotFoundClassification {
  const { allowlist, toolName, registryHasTool, ownerOnly } = params;
  const canSelfGrant = allowlist?.has("site_admin") ?? false;
  if (allowlist && !allowlist.has(toolName)) {
    return { notFoundCase: "policy_denied", canSelfGrant };
  }
  // Owner-only: in the role + the registry, but EasyClaw strips it for a
  // non-owner sender, so it returns "not found" at dispatch. tools_load cannot
  // attach it for a non-owner -> terminal, do NOT loop on tools_load.
  if (registryHasTool && ownerOnly) {
    return { notFoundCase: "owner_only", canSelfGrant };
  }
  return { notFoundCase: registryHasTool ? "not_loaded" : "unknown", canSelfGrant };
}

export function classifyNotFound(params: { agentId: string; toolName: string }): NotFoundClassification {
  return classifyNotFoundFromAllowlist({
    allowlist: readAgentToolAllowlistSync(params.agentId),
    toolName: params.toolName,
    registryHasTool: !!getTool(params.toolName),
    ownerOnly: isOwnerOnlyTool(params.toolName),
  });
}

/**
 * The remedy phrase for a policy-denied tool, forked on whether the agent can
 * change tool policy itself. Single source of truth so every surface that
 * reports a policy denial (tools_load result, the inline STOP, skills) tells
 * the agent the SAME thing and they cannot drift:
 *
 *   - operator (main) agent (canSelfGrant = holds `site_admin`): add it to the
 *     allowlist with `site_admin`, then retry. (It already knows how.)
 *   - any other agent: ask the main agent to widen its policy; never self-grant.
 *
 * Lowercase phrase so it embeds in a sentence or a bullet. `toolLabel` may be a
 * single name or a comma-joined list.
 */
export function policyDeniedRemedy(toolLabel: string, canSelfGrant: boolean): string {
  return canSelfGrant
    ? `you can add ${toolLabel} to the allowlist yourself with \`site_admin\`, then retry (grant only what you genuinely need)`
    : `ask the main agent to add ${toolLabel} to your tool policy (it has \`site_admin\`) -- do not retry or try to self-grant`;
}
