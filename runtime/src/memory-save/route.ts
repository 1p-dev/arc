/**
 * The save route: for an agent in its project, the Memory Spaces a save may
 * go to, most specific first, each with what it holds and when to use it, and
 * the memory systems that keep them, each once. The only code that decides
 * where a save may go. Pure: the spaces, the project's connections and which
 * system keeps a space are handed in, and it makes no model call.
 *
 * Access is Player One's own, checked here: a space the agent may read but
 * not write is not a location. The order is advice with its reasons, not a
 * rule; the agent judges the fit from each space's purpose.
 */

import { memorySystemScopePolicy } from "../knowledge/memory-system-access-store.js";
import {
  resolveMemorySystemAccess,
  type EffectiveMemorySystemAccess,
  type MemorySystemScopePolicy,
} from "../knowledge/memory-system-access.js";
import type { MemorySystemRow } from "../knowledge/memory-systems.js";
import { isProviderDescription } from "../memory-space-registry/describe.js";
import type { RouteFacts, RouteMemory, SaveCaller, SaveLocation, SaveReason, SaveRoute, SaveSystem } from "./types.js";

type Policies = ReadonlyMap<string, MemorySystemScopePolicy> | undefined;

function effectiveAccess(row: MemorySystemRow, agentId: string | undefined, policies: Policies) {
  // Links name a space by its registry id, its `memory_id`.
  const policy = memorySystemScopePolicy(policies, row.memory_id);
  const access: EffectiveMemorySystemAccess = resolveMemorySystemAccess({
    agentId,
    spaceKind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    access: row.access_json,
    policy,
  });
  return { policy, access };
}

/** The same primary, project, global and legacy rights context_search reads. */
export function accessCheck(
  row: MemorySystemRow,
  agentId?: string,
  policies?: Policies,
): { r: boolean; w: boolean; s: boolean } {
  const { access } = effectiveAccess(row, agentId, policies);
  return { r: access.read, w: access.write, s: access.search };
}

/**
 * Why the caller may write here, and the order that gives: the project's own
 * Spaces, then those it gets from the levels above (nearest first), then the
 * agent's primary, then Global, then legacy. With no parent there is nothing
 * inherited, so the order is the one flat projects always had.
 */
function writeReasons(
  row: MemorySystemRow,
  agentId: string | undefined,
  policies: Policies,
): { via: SaveReason[]; priority: number } {
  const { policy, access } = effectiveAccess(row, agentId, policies);
  const shared = row.space_kind === "shared";
  // A Space this project only gets from a level above, when the write is a
  // project write through it.
  const inherited =
    shared && policy.projectWrite && policy.inheritedFrom && access.write && access.scope === "project"
      ? policy.inheritedFrom
      : null;
  const globalWrite = shared && policy.global && policy.globalWrite;
  const via: SaveReason[] = [];
  if (inherited) {
    via.push({ kind: "inherited", projectName: inherited.projectName, depth: inherited.depth });
  } else if (shared && policy.projectLinked && policy.projectWrite) {
    via.push({ kind: "project" });
  }
  if (access.primaryOwner) {
    via.push({ kind: "primary" });
  }
  if (globalWrite) {
    via.push({ kind: "global" });
  }
  if (via.length === 0 && access.write) {
    via.push({ kind: "legacy" });
  }
  const priority =
    shared && policy.projectLinked && policy.projectWrite && !policy.inheritedFrom
      ? 0
      : inherited
        ? 1 + inherited.depth / 10
        : access.primaryOwner
          ? 2
          : globalWrite
            ? 3
            : 4;
  return { via, priority };
}

/** One reason, as the location's when says it. */
function whenOf(reason: SaveReason): string {
  switch (reason.kind) {
    case "project":
      return "This project's memory: what holds for this project";
    case "inherited":
      return `From project ${reason.projectName}: only what is about that project`;
    case "primary":
      return "Your own memory: your role, and what holds across projects";
    case "global":
      return "Every project reads this";
    case "legacy":
      return "Granted to you directly";
  }
}

/** The reasons as one Space's guide labels them ("Writable through: ..."). */
export function writeScopeLabel(via: readonly SaveReason[]): string {
  return via
    .map((reason) => {
      switch (reason.kind) {
        case "project":
          return "current project";
        case "inherited":
          return `from project ${reason.projectName}`;
        case "primary":
          return "primary agent";
        case "global":
          return "global";
        case "legacy":
          return "legacy direct grant";
      }
    })
    .join(", ");
}

/** What a Space holds: its summary, else the first line of its purpose. */
export function spaceDescription(row: MemorySystemRow): string {
  const summary = row.summary?.trim();
  if (summary) {
    return summary;
  }
  const purpose = row.purpose?.trim();
  return purpose ? purpose.split(/\r?\n/, 1)[0].trim() : "";
}

/** Where this caller may save one Space, and its place in the order, or null
 *  when it may not write it. */
function locate(
  caller: SaveCaller,
  row: MemorySystemRow,
  facts: RouteFacts,
): { location: SaveLocation; system: SaveSystem; priority: number } | null {
  if (!accessCheck(row, caller.agentId, facts.policies).w) {
    return null;
  }
  const { via, priority } = writeReasons(row, caller.agentId, facts.policies);
  const system = facts.systemOf(row);
  const ref = facts.refOf?.(row);
  const title = facts.titleOf?.(row) ?? row.title;
  return {
    location: {
      space: row.slug,
      ...(ref ? { ref } : {}),
      ...(title ? { title } : {}),
      description: facts.descriptionOf?.(row) ?? spaceDescription(row),
      when: via.map(whenOf).join(". "),
      system: system.id,
      audience: row.audience,
      via,
    },
    system,
    priority,
  };
}

/** A connected memory as a location: the project's own, or one every project reads, as a Memory Space would be. */
function locateMemory(memory: RouteMemory): { location: SaveLocation; system: SaveSystem; priority: number } {
  const reason: SaveReason = memory.everyProject ? { kind: "global" } : { kind: "project" };
  return {
    location: {
      space: memory.space,
      ...(memory.ref ? { ref: memory.ref } : {}),
      ...(memory.title ? { title: memory.title } : {}),
      description: memory.description,
      ...(isProviderDescription({ kind: "connected", descriptionFrom: memory.descriptionFrom })
        ? { descriptionBy: "provider" as const }
        : {}),
      when: whenOf(reason),
      system: memory.system.id,
      audience: "internal",
      via: [reason],
    },
    system: memory.system,
    priority: memory.everyProject ? 3 : 0,
  };
}

export function saveRoute(caller: SaveCaller, facts: RouteFacts): SaveRoute {
  const located = [
    ...facts.spaces.flatMap((row) => locate(caller, row, facts) ?? []),
    ...(facts.memories ?? []).map(locateMemory),
  ].toSorted(
    (left, right) => left.priority - right.priority || left.location.space.localeCompare(right.location.space),
  );
  const systems = new Map<string, SaveSystem>();
  for (const { system } of located) {
    if (!systems.has(system.id)) {
      systems.set(system.id, system);
    }
  }
  return { systems: [...systems.values()], locations: located.map(({ location }) => location) };
}
