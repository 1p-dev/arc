import { listToolsForAgent } from "../tools/dynamic/catalogue.js";
import { TOOLS_ANY_ACTIVE, TOOLS_SANDBOX_ADMIN } from "../tools/policy/agent-tool-groups.js";

/**
 * The jail floor, as the invoke gate needs to see it.
 *
 * The AUTHORITATIVE list is `SANDBOX_BUILTINS` in
 * `runtime/src/agents/tools/policy/agent-groups-access.ts`. This is a mirror,
 * not a second authority: `platform-tests/unit/sandbox-jail-floor-mirror.test.ts`
 * imports both and fails if they ever differ. Edit the policy list; this one
 * follows.
 *
 * Why a ceiling exists at all. `isToolReachableBySandboxAgent` reads the
 * allowlist persisted in the agent's own config. Provisioning regenerates that
 * from the floor, so the two normally agree -- but "normally agree" is a
 * property of a generator, and every sandbox defect hit on 2026-08-19 was a
 * generator that had drifted from its definition. A config edited by hand, or
 * written by some future path nobody has thought of yet, would be honoured as
 * written. The ceiling makes that impossible rather than unlikely: a jailed
 * agent cannot reach a tool outside the floor no matter what its config says.
 */
export const JAIL_FLOOR: ReadonlySet<string> = new Set([
  "read",
  "summarise_file",
  "todo",
  "oc_context_usage",
  "ui_show",
  "suggestion_record",
  "sandbox_search",
  "sandbox_skills_load",
  "sandbox_memory_search",
  "sandbox_search_get_file",
  "call_say",
  "remote_send",
  "team_chat_display",
]);

/**
 * The prefix an owner-authored custom tool for a jailed agent must carry
 * (`sandbox_prefix_required` in agents/tools/dynamic/tool-create.ts).
 */
export const JAIL_DYNAMIC_TOOL_PREFIX = "sandbox_";

/** The group a jailed agent is pinned to, whose dynamic tools it also sees. */
const JAIL_TOOL_GROUP = "support";

/**
 * Built-in tools that carry the dynamic prefix: the floor's own `sandbox_`
 * tools, the owner's sandbox admin tools (`sandbox_agent_edit`,
 * `sandbox_workspace_*`), and active-agent `sandbox_` tools (`sandbox_nudge`).
 * The prefix alone used to be the ceiling for dynamic tools, which put these
 * tools inside every jail; a name here is never a jailed agent's dynamic tool,
 * and `tool_create` refuses to author one.
 */
export const RESERVED_SANDBOX_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...JAIL_FLOOR, ...TOOLS_SANDBOX_ADMIN, ...TOOLS_ANY_ACTIVE].filter((name) =>
    name.startsWith(JAIL_DYNAMIC_TOOL_PREFIX),
  ),
);

/**
 * The ceiling for one jailed agent: the floor, plus the owner-authored dynamic
 * tools the catalogue grants that agent (by id or through the jail's group),
 * prefixed and not a built-in's name. Asked of the catalogue rather than of
 * the prefix, so a built-in that happens to carry `sandbox_` is outside it.
 * Built once per call and returned as a predicate, for a caller that tests a
 * whole kernel.
 */
export function jailCeiling(agentId: string): (toolName: string) => boolean {
  const dynamics = new Set(
    listToolsForAgent(agentId, JAIL_TOOL_GROUP).filter(
      (name) => name.startsWith(JAIL_DYNAMIC_TOOL_PREFIX) && !RESERVED_SANDBOX_TOOL_NAMES.has(name),
    ),
  );
  return (toolName) => JAIL_FLOOR.has(toolName) || dynamics.has(toolName);
}

/** Whether one name is inside one jailed agent's ceiling, before its own allow/deny is consulted. */
export function isWithinJailCeiling(agentId: string, toolName: string): boolean {
  return jailCeiling(agentId)(toolName);
}
