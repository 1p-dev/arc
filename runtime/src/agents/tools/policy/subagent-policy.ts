/**
 * Subagent tool-policy verdict shared across load, visibility and not-found classification.
 *
 * `createPlayerOneCodingTools` (`pi-tools.ts`) applies `resolveSubagentToolPolicyForSession`
 * for every subagent session, stripping `SUBAGENT_TOOL_DENY_ALWAYS` (including
 * `oc_session_status`), `SUBAGENT_TOOL_DENY_LEAF` (`oc_subagents`, `oc_sessions_spawn`,
 * `oc_agents_list` when `role === "leaf"`; a manager keeps `oc_subagents`), and any configured `tools.subagents.tools` rules.
 *
 * Consulting the same resolver here keeps `tools_load`, hydrated `context_search` attach,
 * the deferred tool plan, and the not-found classifier aligned with construction so a
 * subagent-denied tool is refused honestly up-front instead of persisting to
 * `SessionEntry.loadedTools` and promising "will be available next turn".
 */

import { loadConfig, type PlayerOneConfig } from "../../../config/config.js";
import { isSubagentSessionKey } from "../../../routing/session-key.js";
import {
  isToolAllowedByPolicyName,
  resolveSubagentToolPolicyDetailsForSession,
  SUBAGENT_TOOL_DENY_LEAF,
} from "../../pi-tools.policy.js";
import type { SandboxToolPolicy } from "../../sandbox.js";
import type { SubagentSessionRole } from "../../subagent-capabilities.js";
import { normalizeToolName } from "../../tool-policy-shared.js";

const LEAF_DENY_NORMALIZED = new Set(SUBAGENT_TOOL_DENY_LEAF.map(normalizeToolName));

export type SubagentToolDenial = {
  /** Resolved policy matching `createPlayerOneCodingTools`. */
  policy: SandboxToolPolicy;
  role: SubagentSessionRole;
  depth: number;
  maxSpawnDepth: number;
  /** True when the session's subagent tool policy denies `name`. */
  isDenied: (name: string) => boolean;
  /** Honest, actionable explanation of why `names` cannot attach in this subagent session. */
  reasonFor: (names: readonly string[]) => string;
};

function safeLoadConfig(): PlayerOneConfig | undefined {
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}

export function resolveSubagentToolDenial(
  sessionKey: string | undefined,
  cfg?: PlayerOneConfig,
): SubagentToolDenial | null {
  const trimmed = sessionKey?.trim();
  if (!trimmed || !isSubagentSessionKey(trimmed)) {
    return null;
  }
  const resolvedCfg = cfg ?? safeLoadConfig();
  const { policy, capabilities, maxSpawnDepth } = resolveSubagentToolPolicyDetailsForSession(resolvedCfg, trimmed);
  const isDenied = (name: string) => !isToolAllowedByPolicyName(name, policy);

  const reasonFor = (names: readonly string[]): string => {
    const list = names.join(", ");
    const one = names.length === 1;
    const isLeafDenial =
      capabilities.role === "leaf" && names.some((name) => LEAF_DENY_NORMALIZED.has(normalizeToolName(name)));
    if (isLeafDenial) {
      return (
        `Not available to this subagent session (subagent policy): ${list}. ` +
        `This session has subagent role "leaf" (depth ${capabilities.depth}, maxSpawnDepth ${maxSpawnDepth}), ` +
        (capabilities.canControlChildren
          ? "where subagent policy denies the spawning tools (oc_sessions_spawn, oc_agents_list). "
          : "where subagent policy denies subagent spawning and management tools " +
            "(oc_subagents, oc_sessions_spawn, oc_agents_list). ") +
        `${one ? "It" : "They"} will not attach on this turn or the next turn. ` +
        "Do NOT retry; ask your parent/lead session to handle it, or raise agents.defaults.subagents.maxSpawnDepth."
      );
    }
    return (
      `Not available to this subagent session (subagent policy): ${list}. ` +
      `Subagent tool policy denies ${one ? "this tool" : "these tools"} for this session, so ` +
      `${one ? "it" : "they"} will not attach on this turn or the next turn. ` +
      "Do NOT retry; achieve the goal another way or ask your parent/lead session."
    );
  };

  return {
    policy,
    role: capabilities.role,
    depth: capabilities.depth,
    maxSpawnDepth,
    isDenied,
    reasonFor,
  };
}
