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
  "timer",
  "todo",
  "oc_context_usage",
  "user_prompt",
  "operator_notify",
  "onboarding_complete",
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
 * Whether a name is inside the jail's ceiling at all, before any per-agent
 * allow/deny is consulted. Operator-authored custom tools are covered by the
 * `sandbox_` prefix, which the authoring path already enforces
 * (`sandbox_prefix_required` in agents/tools/dynamic/tool-create.ts) -- that prefix
 * IS the boundary for dynamic tools, so honouring it here does not widen
 * anything the author had not already been forced to declare.
 */
export function isWithinJailFloor(toolName: string): boolean {
  return JAIL_FLOOR.has(toolName) || toolName.startsWith("sandbox_");
}
