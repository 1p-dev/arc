/**
 * Whether a run's `sandbox_search` takes regular expressions.
 *
 * Only for an agent known to be unjailed, in a chat nobody outside started. A
 * pattern is code the caller runs, and one backtracking pattern froze the whole
 * gateway from a public link (sandbox audit, 2026-10-19). A public link only
 * ever reaches a jailed agent (`a2a/open/eligibility.ts`), so the hosted-chat
 * test is a second, independent reason a stranger's turn stays literal: the
 * jail question answers "not jailed" for an id it has no registration for.
 * A connection chat stays literal too, as a turn another party drives.
 */
import { resolveA2aHostedAdmission } from "../a2a/conversation/hosted-turn.js";
import { isAgentJailed } from "./policy/local-resource-principal.js";

export function sandboxSearchAllowsRegex(agentId: string | undefined, sessionKey: string | undefined): boolean {
  return Boolean(agentId) && !isAgentJailed(agentId) && resolveA2aHostedAdmission(sessionKey) === null;
}
