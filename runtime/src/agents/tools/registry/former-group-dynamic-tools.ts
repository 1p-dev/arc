/**
 * What a dynamic tool reaches when a tool group's name goes.
 *
 * A dynamic tool is aimed at agents by id (`availableToAgents`) and at groups
 * by name (`availableToGroups`), and an agent's group is the one its stored
 * override names. When a group is folded into another (`coder` into `worker`,
 * 2026-11-11), reading the old name as the new one would hand every tool aimed
 * at either group to the members of both. The tool config migration is the last
 * moment the stored overrides still say who was in the former group, so that is
 * where the reach is carried over, tool by tool and agent by agent:
 *
 *  - A tool aimed at the former group is aimed at its members by id instead,
 *    and the former name leaves the tool's group list.
 *  - Each member gets, in its stored `deny`, the tools aimed at the group it is
 *    in now that it did not have. Deny wins over every grant
 *    (`applyDynamicTools`), so such a tool stays away until the operator lifts
 *    the deny on the agent's Tools tab.
 *
 * Every agent then holds the dynamic tools it held before, and no other. A tool
 * authored afterwards and aimed at the group reaches all of its members, the
 * former ones included: they are in that group now.
 *
 * A jailed agent is never aimed at by id here. Its stored override is not in
 * effect (a jail is pinned to the support group), so the former group gave it
 * nothing, while a tool that names it by id is inside its ceiling
 * (`resolveSandboxAgentTools`, `jailCeiling`). Its deny entries are still
 * written: they bind only if it is ever taken out of the jail.
 *
 * Definitions are read from disk, never from the catalogue: the boot primes the
 * tool config (and so runs this) before the registrar fills the catalogue
 * (`player-one-registrations/install.ts`), which is also why the registrar sees
 * the rewritten files. A tool still pending its test and one already verified
 * are carried alike; a retired one reaches nobody and is left as written.
 */

import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { readAgentJailStatus } from "../../policy/local-resource-principal.js";
import type { DynamicToolDefinition } from "../dynamic/schema.js";
import { listDefinitionsSync, rewriteDefinitionSync } from "../dynamic/storage.js";
import { currentToolGroupName } from "../policy/former-group-names.js";

const log = createSubsystemLogger("agent-tool-config");

/** An agent whose stored override names a group that has since gone. */
export type FormerGroupMember = {
  agentId: string;
  /** The name its override is stored under. */
  formerGroup: string;
  /** The name that group has now. */
  group: string;
  alsoAllow: readonly unknown[];
  deny: readonly unknown[];
};

/** A definition to write back, with the agents that take the former group's place in it. */
type ReaimedTool = { definition: DynamicToolDefinition; formerGroup: string; agentIds: string[] };

export type FormerGroupReachPlan = {
  reaimed: ReaimedTool[];
  /** Tool names to add to a member's stored `deny`, by agent id. */
  denies: Map<string, string[]>;
  /** Tools left aimed at a former group, because none of its members can be named by id. */
  unclaimed: Array<{ tool: string; formerGroup: string }>;
};

/** The entries of a raw stored `toolConfig` map that sit under a former group name. */
export function membersOfFormerGroups(rawToolConfig: unknown): FormerGroupMember[] {
  if (!rawToolConfig || typeof rawToolConfig !== "object") {
    return [];
  }
  const members: FormerGroupMember[] = [];
  for (const [agentId, value] of Object.entries(rawToolConfig as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.group !== "string") {
      continue;
    }
    const group = currentToolGroupName(entry.group);
    if (group === entry.group) {
      continue;
    }
    members.push({
      agentId,
      formerGroup: entry.group,
      group,
      alsoAllow: Array.isArray(entry.alsoAllow) ? entry.alsoAllow : [],
      deny: Array.isArray(entry.deny) ? entry.deny : [],
    });
  }
  return members;
}

/**
 * Decide what moves. Pure: the definitions and the answer to "can this agent
 * be named by id" come in, the rewritten definitions and the deny entries come
 * out.
 *
 * A member had a tool when the tool named it by id, named its former group, or
 * sat in its stored `alsoAllow`. The id counts on purpose: a re-aimed tool
 * names the member by id, so a run that was cut short between the definitions
 * and the tool config does not deny on its second pass what it re-aimed on its
 * first.
 *
 * A tool nobody can take by id keeps the former name, which matches no group
 * and so reaches nobody, as before. Taking the name out would leave a
 * definition with no target at all, which `validateDefinition` refuses on the
 * tool's next update.
 */
export function planFormerGroupReach(
  members: readonly FormerGroupMember[],
  definitions: readonly DynamicToolDefinition[],
  canBeNamedById: (agentId: string) => boolean,
): FormerGroupReachPlan {
  const plan: FormerGroupReachPlan = { reaimed: [], denies: new Map(), unclaimed: [] };
  const formerGroups = Array.from(new Set(members.map((member) => member.formerGroup)));
  for (const definition of definitions) {
    if (definition.retiredAt) {
      continue;
    }
    const groups: string[] = Array.isArray(definition.availableToGroups) ? definition.availableToGroups : [];
    const agents: string[] = Array.isArray(definition.availableToAgents) ? definition.availableToAgents : [];

    for (const member of members) {
      const had =
        agents.includes(member.agentId) ||
        groups.includes(member.formerGroup) ||
        member.alsoAllow.includes(definition.name);
      if (groups.includes(member.group) && !had && !member.deny.includes(definition.name)) {
        plan.denies.set(member.agentId, [...(plan.denies.get(member.agentId) ?? []), definition.name]);
      }
    }

    let nextGroups = groups;
    let nextAgents = agents;
    for (const formerGroup of formerGroups) {
      if (!groups.includes(formerGroup)) {
        continue;
      }
      const agentIds = members
        .filter((member) => member.formerGroup === formerGroup && canBeNamedById(member.agentId))
        .map((member) => member.agentId);
      if (agentIds.length === 0) {
        plan.unclaimed.push({ tool: definition.name, formerGroup });
        continue;
      }
      nextGroups = nextGroups.filter((name) => name !== formerGroup);
      nextAgents = [...nextAgents, ...agentIds.filter((id) => !nextAgents.includes(id))];
      plan.reaimed.push({
        definition: { ...definition, availableToAgents: nextAgents, availableToGroups: nextGroups },
        formerGroup,
        agentIds,
      });
    }
  }
  return plan;
}

/**
 * Carry every dynamic tool's reach across the group names that have gone, for
 * the stored `toolConfig` map as it is BEFORE its group names are rewritten.
 * Rewrites the definitions that need it and returns the deny entries for the
 * caller to store with the rest of the migration.
 *
 * `complete` is false when a definition could not be written, or when the
 * agent registry cannot say whether a member is jailed. The caller then leaves
 * the stored map and its version as they are, so the next boot finds the
 * former names still in place and does this again; a pass over what an earlier
 * pass already moved changes nothing. Until then the deny entries hold in
 * memory, and a tool that was not re-aimed reaches nobody.
 *
 * With no entry under a former name it reads nothing and writes nothing.
 */
export function carryDynamicToolReachAcrossFormerGroups(rawToolConfig: unknown): {
  denies: Map<string, string[]>;
  complete: boolean;
} {
  const members = membersOfFormerGroups(rawToolConfig);
  if (members.length === 0) {
    return { denies: new Map(), complete: true };
  }
  const jailStatus = new Map(members.map((member) => [member.agentId, readAgentJailStatus(member.agentId)]));
  const plan = planFormerGroupReach(
    members,
    listDefinitionsSync(),
    (agentId) => jailStatus.get(agentId) === "not_jailed",
  );
  const unreadable = members.filter((member) => jailStatus.get(member.agentId) === "unknown");
  if (unreadable.length > 0) {
    log.warn(
      `migrate: the agent registry cannot say whether ${unreadable.map((member) => member.agentId).join(", ")} ` +
        `is jailed, so no dynamic tool was re-aimed; the next boot tries again`,
    );
    return { denies: plan.denies, complete: false };
  }
  let complete = true;
  // One write per definition: a tool aimed at two former groups appears twice,
  // and its last entry carries both changes.
  const lastByTool = new Map(plan.reaimed.map((entry) => [entry.definition.name, entry.definition]));
  for (const definition of lastByTool.values()) {
    try {
      rewriteDefinitionSync(definition);
    } catch (err) {
      complete = false;
      log.warn(
        `migrate: dynamic tool "${definition.name}" could not be re-aimed (${(err as Error).message}); ` +
          `the next boot tries again`,
      );
    }
  }
  for (const { definition, formerGroup, agentIds } of plan.reaimed) {
    log.info(
      `migrate: dynamic tool "${definition.name}" was aimed at group "${formerGroup}", ` +
        `and is aimed at ${agentIds.join(", ")} by id now (the same agents)`,
    );
  }
  for (const { tool, formerGroup } of plan.unclaimed) {
    log.info(
      `migrate: dynamic tool "${tool}" stays aimed at group "${formerGroup}", which no agent is in; it reaches nobody, as before`,
    );
  }
  return { denies: plan.denies, complete };
}
