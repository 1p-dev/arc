/**
 * The operator-tool grant: which agents get the tools an operator package's
 * code registers (private-repo/1p/plans/install-extensions/, phase 3).
 *
 * A grant is a named addition to an agent's tool policy, made at read time
 * and never written to 1p.json. It joins policy at the two layers that decide
 * what an agent gets: the allowlist reader (L3, allowlist.ts), which tools_load,
 * tools_search, the not-found classifier and the visibility tiers all read, and
 * construction (L1, pi-tools.ts and tools-invoke-http.ts), where it joins the
 * profile step. It is not an unclamp: only names an operator package claimed
 * (operator-tool-claims.ts) are added, and at L1 only tools actually built from
 * that package's registration count, so no grant can widen a core or tenant
 * tool by name. A tenant's per-agent `deny` still removes a granted tool.
 *
 * Who is granted: an agent whose resolved policy is one of the trusted
 * profile-backed groups (main, coordinator, worker), read off the policy's
 * profile because a group is not stored on the agent. The package's manifest
 * may narrow that to some of those roles. Never granted: a sandboxed agent
 * (by its entry, by the instance's default jail, or by the run), Engram,
 * passthrough, an imported agent, a `deny: ["*"]` policy, an exclusive
 * `allow` policy (public and support agents, hand-authored restricted ones)
 * and any other profile.
 */

import { agentHasLocalResourcePrincipal, isAgentJailed } from "../../policy/local-resource-principal.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../../policy/system-agents.js";
import { normalizeToolName } from "../../tool-policy-shared.js";
import { profileOfGroup } from "./agent-groups.js";
import {
  isOperatorToolName,
  listOperatorToolClaims,
  operatorToolClaim,
  type OperatorToolClaim,
} from "./operator-tool-claims.js";
import { OPERATOR_TOOL_ROLES, type OperatorToolRole } from "./operator-tool-roles.js";

/** The parts of an `agents.list[i]` entry the grant reads. */
export type OperatorGrantAgentEntry = {
  id?: string;
  sandbox?: unknown;
  tools?: { profile?: string; allow?: unknown; deny?: unknown } | null;
};

/** The provenance a built tool carries (plugins/tool-provenance.ts), as far as the grant reads it. */
type BuiltToolMeta = { pluginId: string; operatorExtension?: true };

/** The operator tool role this agent holds, or null when it is granted no operator tool. */
export function operatorToolRoleOf(entry: OperatorGrantAgentEntry | null | undefined): OperatorToolRole | null {
  const agentId = entry?.id;
  if (!agentId || agentId === ENGRAM_AGENT_ID || agentId === PASSTHROUGH_AGENT_ID) {
    return null;
  }
  // Jailed (read fail-closed: an unreadable registry counts as jailed) or
  // imported: never granted. The entry's own sandbox block is the registry's
  // input, so isAgentJailed already covers it.
  if (isAgentJailed(agentId) || !agentHasLocalResourcePrincipal(agentId)) {
    return null;
  }
  const tools = entry.tools;
  if (!tools || Array.isArray(tools.allow) || (Array.isArray(tools.deny) && tools.deny.includes("*"))) {
    return null;
  }
  return OPERATOR_TOOL_ROLES.find((role) => profileOfGroup(role) === tools.profile) ?? null;
}

function grants(claim: OperatorToolClaim, role: OperatorToolRole): boolean {
  return claim.roles === null || claim.roles.includes(role);
}

/** The operator tool names granted to this agent, sorted, for the allowlist reader (L3). */
export function operatorToolsGrantedTo(entry: OperatorGrantAgentEntry | null | undefined): string[] {
  // An install without operator tools pays nothing on the reader's hot path.
  const claims = listOperatorToolClaims();
  if (claims.length === 0) {
    return [];
  }
  const role = operatorToolRoleOf(entry);
  if (!role) {
    return [];
  }
  return claims.filter(([, claim]) => grants(claim, role)).map(([name]) => name);
}

/**
 * The built tools a run may keep through its profile step (L1), sorted.
 *
 * Only a tool built from an operator package's own registration counts: its
 * provenance says operator, and that package holds the claim on its name. The
 * profile step compares names as normalizeToolName spells them and reads an
 * entry naming a plugin id as every tool that plugin built, so a granted name
 * that any other built tool or any plugin id in the run also spells that way
 * is left out: the grant can never reach a core or tenant tool by name.
 */
export function operatorToolsGrantedInRun<TTool extends { name: string }>(params: {
  tools: readonly TTool[];
  toolMeta: (tool: TTool) => BuiltToolMeta | undefined;
  entry: OperatorGrantAgentEntry | null | undefined;
  /** The run is sandboxed, whatever the entry says. */
  sandboxed?: boolean;
}): string[] {
  if (params.sandboxed || listOperatorToolClaims().length === 0) {
    return [];
  }
  const role = operatorToolRoleOf(params.entry);
  if (!role) {
    return [];
  }
  const granted = new Set<string>();
  const taken = new Set<string>();
  for (const tool of params.tools) {
    const meta = params.toolMeta(tool);
    if (meta) {
      taken.add(meta.pluginId.toLowerCase());
      taken.add(normalizeToolName(meta.pluginId));
    }
    if (meta?.operatorExtension !== true) {
      taken.add(normalizeToolName(tool.name));
      continue;
    }
    const claim = operatorToolClaim(tool.name);
    if (isOperatorToolName(tool.name) && claim?.packageId === meta.pluginId && grants(claim, role)) {
      granted.add(tool.name);
    }
  }
  return Array.from(granted)
    .filter((name) => !taken.has(name))
    .toSorted();
}
