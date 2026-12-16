import { isActiveSandboxModeValue } from "../../canon/agent-local-resource-principal.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentConfig } from "../agent-scope.js";
import { isWithinJailCeiling } from "./jail-floor.js";
import { isToolAllowed } from "./tool-policy.js";

/**
 * Whether a jailed (sandboxed) agent may reach `toolName`. This is the single
 * source of truth for the sandbox tool boundary: the runtime `/tools/invoke`
 * call-time gate AND the plugin's tool-reachability verify both call it, so the
 * two can never disagree.
 *
 * FAIL-CLOSED. The jail allowlist is read DIRECTLY from the persisted agent
 * config -- explicit `tools.sandbox.tools.allow`, else the support-group
 * `tools.allow`, else `[]` -> deny-all. It deliberately does NOT go through
 * `resolveSandboxToolPolicyForAgent`, which falls back to the permissive
 * `DEFAULT_TOOL_ALLOW` (exec/write/apply_patch/sessions_spawn/subagents) when the
 * sandbox field is unset -- that fallback would green-light coding tools for a
 * customer-facing jail. Deny wins over allow (glob-matched).
 *
 * Returns `true` for a NON-sandboxed agent (mode `"off"`): the boundary only
 * applies to jailed agents, so callers can gate on `!isToolReachableBySandboxAgent(...)`.
 *
 * See private-repo/1p/plans/agent-forge-v2/sections/04-sandboxed-agent-track.md.
 */
export function isToolReachableBySandboxAgent(
  cfg: PlayerOneConfig | undefined,
  agentId: string | undefined,
  toolName: string,
): boolean {
  const agentCfg = cfg && agentId ? resolveAgentConfig(cfg, agentId) : undefined;
  const mode = agentCfg?.sandbox?.mode ?? cfg?.agents?.defaults?.sandbox?.mode ?? "off";
  if (!isActiveSandboxModeValue(mode)) {
    return true;
  } // not jailed -> the sandbox boundary does not apply

  const sandboxAllow = agentCfg?.tools?.sandbox?.tools?.allow;
  const mainAllow = agentCfg?.tools?.allow;
  const allow = Array.isArray(sandboxAllow) ? sandboxAllow : Array.isArray(mainAllow) ? mainAllow : [];
  const sandboxDeny = agentCfg?.tools?.sandbox?.tools?.deny;
  const mainDeny = agentCfg?.tools?.deny;
  const deny = [...(Array.isArray(sandboxDeny) ? sandboxDeny : []), ...(Array.isArray(mainDeny) ? mainDeny : [])];

  // Ceiling first: the persisted allowlist can narrow the jail floor, never
  // widen past it, and a `sandbox_` name is inside it only when the dynamic
  // catalogue grants this agent a tool of that name. Provisioning regenerates that allowlist from the floor, so
  // the two normally agree -- but a hand-edited config, or a future writer
  // nobody has thought of, would otherwise be honoured as written.
  if (!isWithinJailCeiling(agentId ?? "", toolName)) {
    return false;
  }

  // Fail-closed: an unset/empty allowlist reaches nothing (never DEFAULT_TOOL_ALLOW).
  return allow.length > 0 && isToolAllowed({ allow, deny }, toolName);
}
