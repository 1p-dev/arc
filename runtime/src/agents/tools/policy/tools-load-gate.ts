/**
 * The gates a tool name passes before it may be loaded into a session: which
 * of these names may this agent load, and why not for the rest.
 *
 * `tools_load` (tools-load.ts) and the hydrated `context_search` attach
 * (search/context-search-hydrated.runtime.ts) both decide here, so the two
 * cannot tell an agent different stories. The order is the advertisement
 * gate's, and each stage hands the next what is left:
 *
 *   1. alias resolution (`resolveToolNames`): a name without the `oc_` prefix of
 *      a tool registered with it means that tool (#869), and a renamed tool's
 *      former name means the tool it became; a name that is neither is unknown;
 *   2. the hard exclusions no policy can lift (`toolHardExclusion`), before the
 *      allowlist, because a tool excluded there is stripped from the agent's
 *      dispatch registry whatever its policy says (#513, #515);
 *   3. the agent's allowlist, where null is an agent with no policy. A name
 *      of the teammate pair that the agent does not hold while it holds the
 *      other (teammate-tools.ts) is left out too, but it is no gap in the
 *      policy: nothing is said when the call also asks for the one it holds
 *      (a toolset names both), and otherwise the refusal names that one;
 *   4. owner-only names, which only an owner run can dispatch: loading one for
 *      anyone else would persist a name that returns "Tool not found" forever.
 *
 * Pure: the allowlist, the owner verdict and the catalogue's `exists` arrive as
 * arguments. A sandboxed agent has no loader (it keeps `sandbox_search` and its
 * kernel), so `isSandbox` is false here as it always was in `tools_load`.
 */

import { resolveOcToolAlias, stripBareRouterPrefix, stripRouterMcpToolPrefix } from "../registry/tool-name-alias.js";
import { policyDeniedRemedy } from "./not-found.js";
import { isOwnerOnlyToolName } from "./owner-only.js";
import { renamedToolName } from "./stale-tool-name.js";
import { teammateToolHeldInPlaceOf } from "./teammate-tools.js";
import { toolHardExclusion, type ToolHardExclusion } from "./tool-hard-exclusions.js";

export type ResolvedToolNames = {
  /** The registered spelling of each requested name that exists, in request order. */
  accepted: string[];
  /** Requested names that are not registered tools. */
  unknown: string[];
  /** Requested spelling -> registered spelling, for the names that differed. */
  aliases: Record<string, string>;
};

/** Stage 1: each requested name to the tool it means, or to unknown. */
export function resolveToolNames(
  requested: readonly string[],
  exists: (name: string) => boolean,
  options: { allowBareRouterPrefix?: boolean } = {},
): ResolvedToolNames {
  const accepted: string[] = [];
  const unknown: string[] = [];
  const aliases: Record<string, string> = {};
  for (const name of requested) {
    const stripped = stripRouterMcpToolPrefix(name);
    const bare = options.allowBareRouterPrefix ? stripBareRouterPrefix(name) : undefined;
    const renamed = renamedToolName(name) ?? (stripped ? renamedToolName(stripped) : undefined);
    const canonical =
      resolveOcToolAlias(name, exists) ??
      (renamed && exists(renamed) ? renamed : undefined) ??
      (bare && exists(bare) ? bare : undefined);
    if (canonical) {
      accepted.push(canonical);
      if (canonical !== name) {
        aliases[name] = canonical;
      }
    } else {
      unknown.push(name);
    }
  }
  return { accepted, unknown, aliases };
}

export type ToolLoadGateInput = {
  /** Registered names to check, without duplicates. */
  names: readonly string[];
  agentId: string;
  /** The agent's allowlist; null when it has no policy. */
  allowlist: ReadonlySet<string> | null;
  /** The run holds owner authority (`registrationSenderIsOwner === true`). */
  isOwner: boolean;
  /**
   * The owner-only verdict; the registry's names by default. A caller that
   * loads an agent's MCP tools passes `agentToolIsOwnerOnly`, which adds a
   * signed server's tools (`./mcp-tools.ts`).
   */
  isOwnerOnly?: (name: string) => boolean;
  /**
   * Optional session-level subagent policy check (`./subagent-policy.ts`).
   * Returns true when `createPlayerOneCodingTools` strips `name` under the
   * session's subagent tool policy, so the loader refuses it up-front instead
   * of persisting a name that can never attach.
   */
  isSubagentDenied?: (name: string) => boolean;
};

export type ToolLoadGate = {
  /** Names no policy can grant, each with the exclusion that covers it. */
  excluded: Array<{ name: string } & ToolHardExclusion>;
  /** Names left once the hard exclusions are out. */
  afterExclusion: string[];
  /** Names the agent's allowlist does not hold, for the operator to grant. */
  unavailable: string[];
  /**
   * Names of the teammate pair the allowlist does not hold while it holds the
   * other (`held`), asked for without that one. Not in `unavailable`.
   */
  heldInPlace: Array<{ name: string; held: string }>;
  /** Names left once the allowlist is applied. */
  afterAllowlist: string[];
  /** Owner-only names, blocked because the run holds no owner authority. */
  ownerOnly: string[];
  /** Names stripped by this session's subagent tool policy (e.g. leaf deny or subagent deny list). */
  subagentDenied: string[];
  /** What may be loaded: the names that cleared every stage. */
  permitted: string[];
};

/** Stages 2 to 5, each handing the next what is left. */
export function gateToolLoad(input: ToolLoadGateInput): ToolLoadGate {
  const { names, agentId, allowlist, isOwner } = input;
  const excluded = names.flatMap((name) => {
    const exclusion = toolHardExclusion(name, { agentId, isSandbox: false });
    return exclusion ? [{ name, ...exclusion }] : [];
  });
  const excludedNames = new Set(excluded.map((entry) => entry.name));
  const afterExclusion = names.filter((name) => !excludedNames.has(name));
  const outsideAllowlist = allowlist ? afterExclusion.filter((name) => !allowlist.has(name)) : [];
  const pairHeld = new Map(
    outsideAllowlist.flatMap((name) => {
      const held = teammateToolHeldInPlaceOf(name, allowlist);
      return held ? [[name, held] as const] : [];
    }),
  );
  const unavailable = outsideAllowlist.filter((name) => !pairHeld.has(name));
  const heldInPlace = Array.from(pairHeld, ([name, held]) => ({ name, held })).filter(
    (entry) => !names.includes(entry.held),
  );
  const afterAllowlist = allowlist ? afterExclusion.filter((name) => allowlist.has(name)) : afterExclusion;
  const ownerOnly = isOwner ? [] : afterAllowlist.filter(input.isOwnerOnly ?? isOwnerOnlyToolName);
  const blocked = new Set(ownerOnly);
  const afterOwnerOnly = afterAllowlist.filter((name) => !blocked.has(name));
  const subagentDenied = input.isSubagentDenied ? afterOwnerOnly.filter(input.isSubagentDenied) : [];
  const subagentBlocked = new Set(subagentDenied);
  const permitted = afterOwnerOnly.filter((name) => !subagentBlocked.has(name));
  return { excluded, afterExclusion, unavailable, heldInPlace, afterAllowlist, ownerOnly, subagentDenied, permitted };
}

export type ToolLoadRefusalCode =
  | "unknown_tool"
  | "excluded_by_design"
  | "unavailable_for_agent"
  | "owner_only"
  | "subagent_policy_denied";

export type ToolLoadRefusal = {
  name: string;
  code: ToolLoadRefusalCode;
  /** One sentence that reads after "not attached,": what is true and what will not change it. */
  reason: string;
};

/**
 * Every name the gates turned away, with a reason an agent can act on. The
 * order is the stages': unknown, excluded, unavailable, owner-only. All four
 * are terminal for this call and none is persisted. `forAnotherSession` is a
 * load into a session other than the caller's (pins at `teammate` start or
 * from the gateway), whose own runs lack
 * the authority, so the owner-only reason speaks of them.
 */
export function toolLoadRefusals(
  unknown: readonly string[],
  gate: ToolLoadGate,
  options: { forAnotherSession?: boolean; subagentDenialReason?: (name: string) => string } = {},
): ToolLoadRefusal[] {
  return [
    ...unknown.map((name) => ({
      name,
      code: "unknown_tool" as const,
      reason:
        'it is not a registered tool on this platform. Find the right one with context_search (attach: ["tools"]).',
    })),
    ...gate.excluded.map((entry) => ({
      name: entry.name,
      code: "excluded_by_design" as const,
      reason: `it is excluded by design, not by policy. ${entry.reason} Do not retry.`,
    })),
    ...gate.unavailable.map((name) => ({
      name,
      code: "unavailable_for_agent" as const,
      reason: `it is not in this agent's tool policy; ${policyDeniedRemedy(name)}.`,
    })),
    ...gate.heldInPlace.map(({ name, held }) => ({
      name,
      code: "unavailable_for_agent" as const,
      reason: `it is not in this agent's tool policy; ${policyDeniedRemedy(name, held)}.`,
    })),
    ...gate.ownerOnly.map((name) => ({
      name,
      code: "owner_only" as const,
      reason: options.forAnotherSession
        ? "it is an owner-only tool, and that session's runs do not carry the operator's authority, so it would answer not found there."
        : "it is an owner-only tool, dispatchable only with owner authority, which this run does not have, so loading it would attach a name that answers not found. Do not retry; hand the work to the owner or operator agent.",
    })),
    ...gate.subagentDenied.map((name) => ({
      name,
      code: "subagent_policy_denied" as const,
      reason:
        options.subagentDenialReason?.(name) ??
        "it is denied by this subagent session's tool policy and will not attach on this turn or the next turn. Do not retry.",
    })),
  ];
}
