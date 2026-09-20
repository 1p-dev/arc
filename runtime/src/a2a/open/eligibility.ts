/**
 * Which agents may be reached by a stranger, asked the same way every time.
 *
 * THE ANSWER MUST BE EXACTLY `sandboxed`, never `!== "local"`. The resolver
 * answers `local` for an agent id it has no registration for, deliberately and
 * for the reasons its canon module states, so testing for "not local" would
 * admit an agent whose registration momentarily failed to parse. Testing for
 * "is sandboxed" fails closed on exactly that case.
 *
 * ASKED THREE TIMES, and the repetition is the design rather than caution. Once
 * when the publication is opened, because an ineligible agent must not be
 * openable at all. Once on every request, because an operator can take an agent
 * out of the jail at any moment by editing its `sandbox` block and the open link
 * would otherwise go on serving an agent that had quietly acquired a workspace,
 * a vault surface and a shell. And once more immediately before the turn is
 * delivered, because admission answers inside the HTTP request and the turn runs
 * later off the durable queue: in that window the call-time tool gate
 * (`agents/sandbox/reachability.ts`) reads the config afresh and returns early
 * for `mode === "off"`, so an in-flight open turn would execute a stranger's
 * text with an unjailed tool set. Chunk B makes the third call; this module is
 * what all three ask.
 *
 * THE PER-REQUEST COST IS ONE MAP LOOKUP. The projection behind the resolver is
 * cached on `configSourceCacheKey()`, which moves for a root-config edit, an
 * agent directory change and any config write this process commits, so a fresh
 * answer needs no config read in the common case and cannot be stale after one.
 *
 * AND THE TWO PREDICATES DISAGREE IN THE SAFE DIRECTION. The canon reads
 * `{mode: "off"}`, `{mode: "none"}` and `{mode: "disabled"}` as not sandboxed;
 * the call-time tool gate treats only the literal `"off"` as unjailed. An agent
 * on `"none"` or `"disabled"` is therefore jailed by the tool gate and
 * INELIGIBLE here, which is the direction that cannot hurt anybody.
 */

import {
  resolveAgentLocalResourcePrincipal,
} from "../../agents/policy/local-resource-principal.js";
import type { AgentLocalResourcePrincipal } from "../../canon/agent-local-resource-principal.js";

/**
 * The one principal an open publication may serve.
 *
 * The comparison below spells the literal rather than reading this constant,
 * because `AgentLocalResourcePrincipal` is a union and comparing against a value
 * of that type narrows nothing: the constant is what a reader and a test name,
 * and a test pins the two together.
 */
export const A2A_OPEN_REQUIRED_PRINCIPAL: AgentLocalResourcePrincipal = "sandboxed";

export type A2aOpenEligibility =
  | { eligible: true; principal: "sandboxed" }
  | {
      eligible: false;
      /** What the resolver actually said, for the operator-facing sentence. */
      principal: AgentLocalResourcePrincipal;
    };

/**
 * May this agent be published openly, right now?
 *
 * Takes an agent id rather than a publication, because the publish path, the
 * admission path and the turn all hold a different object and all three need the
 * same answer about the same agent.
 */
export function resolveA2aOpenEligibility(agentId: string | null | undefined): A2aOpenEligibility {
  const principal = resolveAgentLocalResourcePrincipal(agentId);
  return principal === "sandboxed" ? { eligible: true, principal } : { eligible: false, principal };
}

export function isA2aOpenEligible(agentId: string | null | undefined): boolean {
  return resolveA2aOpenEligibility(agentId).eligible;
}

/**
 * Why an operator cannot open this one, in a sentence a page can show.
 *
 * A control that simply vanishes teaches nothing, so the page shows it disabled
 * with this beside it.
 */
export function a2aOpenIneligibilityDetail(principal: AgentLocalResourcePrincipal): string {
  return principal === "none"
    ? "this agent runs on another instance, so this instance cannot bound what it does"
    : "only a sandboxed agent can be opened to anyone: put it in the jail first, and everything it can reach is bounded by the sandbox";
}
