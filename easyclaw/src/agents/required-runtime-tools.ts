import type { OpenClawConfig } from "../config/types.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { resolveAgentConfig } from "./agent-scope.js";

/**
 * The tools an ordinary agent keeps whatever its policy says.
 *
 * This lives in its own leaf module for two reasons. It is imported by
 * pi-tools for the runtime, and by tests/unit/required-runtime-tools-seam.test.ts
 * to pin it against the plugin's visibility floor -- a test that cannot import
 * pi-tools, which pulls the whole extension graph with it.
 *
 * THE LAYERING, because #339 turned on it. This rule protects a name from the
 * GATEWAY's policy filter and passes it to the plugin as an allowlist entry.
 * It cannot attach a tool: whether a tool reaches the turn at all is decided by
 * `resolveToolVisibility` in plugin/src/tools-visibility.ts, which keeps its own
 * predicates (requiresToolLoader / requiresTeammateTool / requiresOperatorNotifyTool).
 * A name required here but not there is silently absent, which is exactly how
 * operator_notify stayed blocked after 9cf9296da changed only this side. The
 * two are kept in step by the seam test; change both or neither.
 */

export const TOOLS_LOAD_NAME = "tools_load";
export const TEAMMATE_TOOL_NAME = "teammate";
export const OPERATOR_NOTIFY_TOOL_NAME = "operator_notify";

export function requiredRuntimeToolNames(
  cfg: OpenClawConfig | undefined,
  agentId: string | undefined,
  sandboxed: boolean,
): string[] {
  // tools_load only exposes tools already permitted by the agent policy. It is
  // the progressive-disclosure entry point, so ordinary agents must retain it
  // even when a hand-written policy omits it. Sandboxed and system-only agents
  // intentionally keep their dedicated, fixed tool surfaces.
  if (!agentId || sandboxed || agentId === "passthrough" || isEngramAgentId(agentId)) {
    return [];
  }
  const tools = cfg ? resolveAgentConfig(cfg, agentId)?.tools : undefined;
  if (tools?.deny?.includes("*")) {
    return [];
  }
  const required = [TOOLS_LOAD_NAME];
  // operator_notify is the guaranteed verification route to the operator: a
  // one-way alert with no external reach. An exclusive `allow` must NOT remove
  // it — an agent restricted to a public/support surface is exactly the agent
  // that needs an auditable path to the operator when a request looks like
  // impersonation or data export (#339). Sandboxed agents carry it via the
  // jail floor instead.
  required.push(OPERATOR_NOTIFY_TOOL_NAME);
  // A top-level `allow` is an exclusive public/support policy. Do not widen it
  // into internal team chat unless the operator explicitly included teammate.
  // Profile-backed policies (including hand-authored `minimal` agents) are
  // trusted internal agents and must retain the reply tool required by A2A.
  const exclusiveAllow = tools?.allow;
  if (!exclusiveAllow || exclusiveAllow.includes(TEAMMATE_TOOL_NAME)) {
    required.push(TEAMMATE_TOOL_NAME);
  }
  return required;
}
