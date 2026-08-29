/**
 * Shared per-agent tool-allowlist reader + not-found classifier.
 *
 * Single source of truth for "is tool X available to agent Y", used by BOTH
 * `tools_load` (load-time `unavailable_for_agent` check) and the dispatch-time
 * failure classifier (`tool-not-found-tracker` via the before_message_write
 * hook). Keeping one reader means the two paths can never disagree about whether
 * a tool is policy-denied.
 *
 * The allowlist is the agent's resolved `tools.allow` + `tools.alsoAllow`
 * (minus `deny`) from openclaw.json, plus the permanent runtime-tool floor for
 * ordinary agents. This does NOT otherwise expand the EasyClaw `profile`: a
 * profile-only tool is not seen here. That matches what progressive disclosure
 * can load: a tool must be in allow/alsoAllow (a tool group) to be loadable, not
 * merely in a profile.
 *
 * Returns null only when a readable config has no policy for the agent
 * (unmanaged agents are unclamped). Config read/parse failures fail closed so
 * an unavailable policy authority can never be mistaken for an unrestricted
 * agent.
 */

import { promises as fsp, readFileSync, statSync } from "node:fs";
import { ENGRAM_AGENT_ID, isActiveSandboxMode } from "easy/plugin-sdk/easy-agents";
import { composeAgentsIntoConfig } from "easy/plugin-sdk/easy-config";
import { getTool } from "easy/plugin-sdk/easy-tool-registry";
import { isOwnerOnlyToolName } from "easy/plugin-sdk/tool-policy";
import { getConfigPath } from "easy/plugin-sdk/easy-paths";
const PASSTHROUGH_AGENT_ID = "passthrough";
const TOOLS_LOAD_NAME = "tools_load";
const TEAMMATE_TOOL_NAME = "teammate";
const OPERATOR_NOTIFY_TOOL_NAME = "operator_notify";

type ConfigShape = {
  agents?: {
    list?: Array<{
      id?: string;
      sandbox?: unknown;
      tools?: AgentToolPolicy;
    }>;
  };
};

type AgentEntry = NonNullable<NonNullable<ConfigShape["agents"]>["list"]>[number];

export type AgentToolPolicy = {
  profile?: string;
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
};

function agentEntryFromConfig(config: ConfigShape | null, agentId: string): AgentEntry | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return null;
  return list.find((agent) => agent?.id === agentId) ?? null;
}

export function toolPolicyFromConfig(
  config: ConfigShape | null,
  agentId: string,
): AgentToolPolicy | null {
  const entry = agentEntryFromConfig(config, agentId);
  return entry ? (entry.tools ?? null) : { deny: ["*"] };
}

/**
 * THE OWNER of "which tools survive any policy". This set is folded into the
 * allowlist that tools_load, tools_search, the not-found classifier and the
 * visibility tiers all consume, so a name here reaches the agent; a name only
 * in tools-visibility's predicates is advertised and then refused by the
 * loader, which is how operator_notify stayed blocked on the live re-run of
 * #339 after the first two fixes (the gateway rule in
 * easyclaw/src/agents/required-runtime-tools.ts and the visibility floor were
 * both right, and this reader was the layer the loader asked). The seam test
 * compares the gateway's rule against this reader's output; change both or
 * neither.
 */
function requiredOrdinaryRuntimeTools(entry: AgentEntry, tools: AgentToolPolicy): Set<string> {
  const agentId = entry.id;
  if (
    !agentId ||
    agentId === PASSTHROUGH_AGENT_ID ||
    agentId === ENGRAM_AGENT_ID ||
    isActiveSandboxMode(entry.sandbox)
  ) {
    return new Set();
  }

  // operator_notify: the one-way route to the operator that an exclusive
  // public/support allowlist must not be able to remove (#339). Sandboxed
  // agents carry it on the jail floor, which is why the sandbox check above
  // returns before this.
  const required = new Set([TOOLS_LOAD_NAME, OPERATOR_NOTIFY_TOOL_NAME]);
  // `tools.allow` is an exclusive public/support policy. It always needs the
  // loader so its explicit surface remains reachable, but team chat stays out
  // unless the operator deliberately included it. Profile-backed policies use
  // the ordinary trusted-agent floor and always retain teammate.
  if (!Array.isArray(tools.allow) || tools.allow.includes(TEAMMATE_TOOL_NAME)) {
    required.add(TEAMMATE_TOOL_NAME);
  }
  return required;
}

/** Resolve an agent's allowlist (allow + alsoAllow, minus deny) from a composed config.
 *  Exported for unit tests (drive it with resolveTools(group) output) so the reader's
 *  ACTUAL output -- what tools_load / tools_search / the classifier consume -- is pinned,
 *  including the invariant that main (profile:"full") is NOT treated as unclamped (which
 *  would over-grant the coordinator-only plugin tools). */
export function allowlistFromConfig(
  config: ConfigShape | null,
  agentId: string,
): Set<string> | null {
  const entry = agentEntryFromConfig(config, agentId);
  if (!entry) return new Set();
  const tools = entry.tools;
  if (!tools) return null;
  const explicitAllow = [...(tools.allow ?? []), ...(tools.alsoAllow ?? [])].filter(
    (t): t is string => typeof t === "string",
  );
  const deny = new Set(tools.deny ?? []);
  // `deny: ["*"]` is an explicit deny-all contract. Returning null here
  // would mean "no ceiling" to every allowlist consumer and silently expose
  // plugin tools for a relay-style agent whose id is not literally passthrough.
  if (deny.has("*")) return new Set();
  const required = requiredOrdinaryRuntimeTools(entry, tools);
  const allow = new Set([...explicitAllow, ...required]);
  // A configured exclusive empty allowlist is a real closed policy. Only a
  // readable config with no policy at all is represented by null.
  if (allow.size === 0) return Array.isArray(tools.allow) ? new Set() : null;
  return new Set([...allow].filter((tool) => required.has(tool) || !deny.has(tool)));
}

/**
 * Async reader (used by tools_load, which already runs in an async tool body).
 * Unreadable or invalid config means the policy authority is unavailable, so
 * fail closed with an empty allowlist. Null remains reserved for a readable
 * config with no policy for this agent.
 */
export async function readAgentToolAllowlist(agentId: string): Promise<Set<string> | null> {
  return (await readAgentToolAllowlistDetailed(agentId)).allowlist;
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
): Promise<AgentToolAllowlistRead> {
  try {
    const raw = await fsp.readFile(getConfigPath(), "utf-8");
    return {
      allowlist: allowlistFromConfig(composeAgentsIntoConfig(JSON.parse(raw)) as ConfigShape, agentId),
      policyAvailable: true,
    };
  } catch {
    return { allowlist: new Set(), policyAvailable: false };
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
    configCache = null;
    return null;
  }
}

/** Sync counterpart of readAgentToolAllowlist, mtime-cached and fail-closed. */
export function readAgentToolAllowlistSync(agentId: string): Set<string> | null {
  const config = loadComposedConfigSync();
  return config ? allowlistFromConfig(config, agentId) : new Set();
}

/** Policy shape used to distinguish trusted profile-backed agents from
 * exclusive public/support allowlists. An unavailable authority is represented
 * as deny-all so visibility cannot re-add protected tools around the closed
 * allowlist. */
export function readAgentToolPolicySync(agentId: string): AgentToolPolicy | null {
  const config = loadComposedConfigSync();
  return config ? toolPolicyFromConfig(config, agentId) : { deny: ["*"] };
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
export const TOOL_NOT_FOUND_CAPTURE_REGEX =
  /Tool\s+([A-Za-z0-9_:.-]+)\s+(?:not found|is not available)/i;
export const TOOL_NOT_FOUND_MESSAGE_REGEX =
  /\btool\s+["'`]?[A-Za-z0-9_:.-]+["'`]?\s+(?:not found|is not available)\b/i;

export type NotFoundCase = "unknown" | "not_loaded" | "policy_denied" | "owner_only";

export type NotFoundClassification = {
  notFoundCase: NotFoundCase;
};

/**
 * Classify a dispatch-time "Tool X not found" into the four cases the model
 * must handle differently. Synchronous (hook-safe) and fail-closed when the
 * policy authority is unavailable.
 *
 * - allowlist excludes the tool       -> policy_denied (registered, role-gated)
 * - in role, owner-only NAME          -> owner_only (stripped for non-owner sender)
 * - allowlist null/includes it, registry has it -> not_loaded (loadable)
 * - registry lacks it                 -> unknown (wrong name / hallucination)
 *
 * A null allowlist (readable config, unmanaged agent) NEVER yields
 * policy_denied: it falls through to owner_only/not_loaded/unknown. An
 * unreadable config resolves to an empty set before this function and therefore
 * yields policy_denied.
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
  /** The NAME is owner-only (dispatchable only in an owner session), per the
   *  gateway's one owner-only source. */
  ownerOnly?: boolean;
}): NotFoundClassification {
  const { allowlist, toolName, registryHasTool, ownerOnly } = params;
  if (allowlist && !allowlist.has(toolName)) {
    return { notFoundCase: "policy_denied" };
  }
  // Owner-only: in the role, but EasyClaw strips it for a non-owner sender,
  // so it returns "not found" at dispatch. tools_load cannot attach it for a
  // non-owner -> terminal, do NOT loop on tools_load. Decided by the name
  // alone: an owner-only tool the catalogue does not list (whatsapp_login, an
  // extension's tool) is still owner-only, not "unknown".
  if (ownerOnly) {
    return { notFoundCase: "owner_only" };
  }
  return { notFoundCase: registryHasTool ? "not_loaded" : "unknown" };
}

export function classifyNotFound(params: {
  agentId: string;
  toolName: string;
}): NotFoundClassification {
  return classifyNotFoundFromAllowlist({
    allowlist: readAgentToolAllowlistSync(params.agentId),
    toolName: params.toolName,
    registryHasTool: !!getTool(params.toolName),
    ownerOnly: isOwnerOnlyToolName(params.toolName),
  });
}

/**
 * The remedy phrase for a policy-denied tool. Per-agent policy is intentionally
 * operator-managed through one authority; no runtime agent may self-grant with
 * a generic config writer. Single source of truth keeps tools_load, search and
 * loop-stop guidance aligned.
 *
 * Lowercase phrase so it embeds in a sentence or a bullet. `toolLabel` may be a
 * single name or a comma-joined list.
 */
export function policyDeniedRemedy(toolLabel: string): string {
  return `ask the operator to add ${toolLabel} in Agents > Advanced > Tools, then retry -- do not try to self-grant or change tools.* with \`site_admin\``;
}
