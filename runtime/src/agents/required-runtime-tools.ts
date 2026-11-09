import { TOOLS_LOAD_NAME } from "../canon/tools-load-call.js";
import type { PlayerOneConfig } from "../config/types.js";
import { resolveAgentConfig } from "./agent-scope.js";
import { isActiveSandboxMode } from "./sandbox/sandboxed-agents.js";
import {
  requiresOperatorNotifyTool,
  requiresTeammateTool,
  requiresToolLoader,
  type AgentToolPolicy,
} from "./tools/policy/visibility.js";

/**
 * The tools an ordinary agent keeps whatever its policy says.
 *
 * This is a READ of the floor, not a rule of its own: the predicates in
 * `tools/policy/visibility.ts` are the one owner of "which names survive any
 * policy", consulted by the visibility resolver (attachment) and by this
 * function (protection from the runtime's own policy filter, pi-tools
 * `protectedToolNames`). #339 happened because this file used to carry a
 * parallel rule body that could diverge from the attachment decision; the
 * truth table both sides must satisfy is pinned in
 * platform-tests/unit/required-runtime-floor.test.ts.
 *
 * Stays a leaf module: imported by pi-tools for the runtime and by the
 * repo-root test lane, which cannot import pi-tools (it pulls the whole
 * extension graph with it).
 */

// The loader's name is the canon's (`canon/tools-load-call.ts`), re-exported under the name its readers here use.
export { TOOLS_LOAD_NAME };
export const TEAMMATE_TOOL_NAME = "teammate";
export const OPERATOR_NOTIFY_TOOL_NAME = "operator_notify";

export function requiredRuntimeToolNames(
  cfg: PlayerOneConfig | undefined,
  agentId: string | undefined,
  sandboxed: boolean,
): string[] {
  const id = agentId ?? "";
  const entry = cfg && id ? resolveAgentConfig(cfg, id) : undefined;
  const policy: AgentToolPolicy | null = (entry?.tools as AgentToolPolicy | undefined) ?? null;
  // The run's sandbox context OR the agent's own registration. A jailed agent
  // whose run arrived without sandbox context is still a jailed agent, and the
  // floor below must not hand it the ordinary agent's protected names: that
  // gap is exactly where operator_notify reached a jailed run (ruling,
  // 2026-10-20).
  const jailed = sandboxed || isActiveSandboxMode(entry?.sandbox);
  const required: string[] = [];
  // tools_load only exposes tools already permitted by the agent policy. It is
  // the progressive-disclosure entry point, so ordinary agents must retain it
  // even when a hand-written policy omits it. Sandboxed and system-only agents
  // intentionally keep their dedicated, fixed tool surfaces.
  if (requiresToolLoader(id, jailed, policy)) {
    required.push(TOOLS_LOAD_NAME);
  }
  // operator_notify is the guaranteed verification route to the operator: a
  // one-way alert with no external reach. An exclusive `allow` must NOT remove
  // it — an agent restricted to a public/support surface is exactly the agent
  // that needs an auditable path to the operator (#339). Sandboxed agents do
  // not have it (operator ruling, 2026-10-20).
  if (requiresOperatorNotifyTool(id, jailed, policy)) {
    required.push(OPERATOR_NOTIFY_TOOL_NAME);
  }
  // A top-level `allow` is an exclusive public/support policy. Do not widen it
  // into internal team chat unless the operator explicitly included teammate.
  if (requiresTeammateTool(id, jailed, policy)) {
    required.push(TEAMMATE_TOOL_NAME);
  }
  return required;
}
