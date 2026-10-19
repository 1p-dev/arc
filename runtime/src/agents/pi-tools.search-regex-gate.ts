/**
 * Whether a run's `sandbox_search` takes regular expressions.
 *
 * A pattern is code the caller runs, and one backtracking pattern froze the
 * whole gateway from a public link (sandbox audit, 2026-10-19). The tool only
 * exists in sandboxed runs, so literal text is the safe answer, and the gate
 * FAILS CLOSED: regex needs every one of these to be positively true.
 *
 *   - The run names its agent explicitly. An id derived from the session key
 *     is not enough: a key without an agent prefix resolves to the default
 *     agent, so a jailed agent's run (compaction once passed its session id as
 *     the key) could be judged by another agent's verdict.
 *   - The session key is a well-formed `agent:<id>:...` key of that same agent.
 *   - The agent's registration says `local`. Not "not jailed": the principal
 *     resolver answers `local` for an id it has no registration for, and its
 *     cache is empty when the config has never parsed.
 *   - Nobody outside started the chat: no hosted A2A admission, public link or
 *     connection. A public link only ever reaches a jailed agent
 *     (`a2a/open/eligibility.ts`), so this is a second, independent reason a
 *     stranger's turn stays literal.
 */
import { resolveA2aHostedAdmission } from "../a2a/conversation/hosted-turn.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { agentPrincipalOnRegistration } from "./policy/local-resource-principal.js";

export function sandboxSearchAllowsRegex(agentId: string | undefined, sessionKey: string | undefined): boolean {
  if (!agentId?.trim() || !sessionKey?.trim()) {
    return false;
  }
  const id = normalizeAgentId(agentId);
  const keyed = parseAgentSessionKey(sessionKey);
  if (!keyed || normalizeAgentId(keyed.agentId) !== id) {
    return false;
  }
  try {
    return agentPrincipalOnRegistration(id) === "local" && resolveA2aHostedAdmission(sessionKey) === null;
  } catch {
    // A registry or a store that will not read gives no positive answer.
    return false;
  }
}
