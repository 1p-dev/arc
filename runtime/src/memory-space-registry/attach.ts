/**
 * The one attach path (private-repo/1p/plans/memory-space-providers/
 * sections/10-one-registry-of-memory-spaces.md, "One attach path"): attaching
 * any memory space to a project, detaching it, its access there and using it in
 * every project. Whether a project searches it automatically is a knowledge
 * setting (`context_connections` `inheritance_update`), which names a memory
 * space through `requireAttachableMemorySpace` too. The Knowledge
 * page and the project connections tool (`context_connections`), the Memories
 * page's global switch and Projects tab, `memory_system_register`, the memory
 * accounts' connect step and their tool all come through here, so each checks
 * the same things and none can attach what another cannot. Plugin code reaches
 * it through `player-one/plugin-sdk/projects`.
 *
 * One access vocabulary, `use` (searched and read) or `manage` (agents may also
 * save to it), capped by what the space's provider allows (`access-cap.ts`). An
 * agent's primary space follows its agent and is never attached on its own,
 * and `manage` in every project needs explicit confirmation, because every
 * agent can then save to it. A caller names a space by its registry id, or in
 * an older form the registry accepts (`resolveMemorySpace`); every link written
 * names it by its registry id. A repository space's new links are searched
 * only when named, by default (`repository-search.ts`).
 */

import {
  deleteGlobalMemoryConnection,
  deleteProjectMemoryConnection,
  getGlobalMemoryConnection,
  listGlobalMemoryConnections,
  listMemoryProjectConnections,
  setGlobalMemoryConnection,
  setProjectMemoryConnection,
} from "../projects/memory-connections.js";
import { getProject } from "../projects/store.js";
import { requireWithinCap, type MemorySpaceAccess } from "./access-cap.js";
import { connectAgainStep } from "./connect-again.js";
import { MemorySpaceRefusal, quotedInput } from "./refusal.js";
import { listConnectAgainMemorySpaces, resolveMemorySpace, type MemorySpace } from "./registry.js";
import { searchRepositoryOnlyWhenNamed, topLevelProjectIds } from "./repository-search.js";

/** The access a link gives: the vocabulary the tools and pages speak. */
export type MemoryLinkPolicy = MemorySpaceAccess;

function storeAccess(access: MemoryLinkPolicy): "knowledge" | "knowledge_write" {
  return access === "manage" ? "knowledge_write" : "knowledge";
}

function accessOf(stored: "knowledge" | "knowledge_write"): MemoryLinkPolicy {
  return stored === "knowledge_write" ? "manage" : "use";
}

function requireLinkPolicy(value: unknown): MemoryLinkPolicy {
  if (value === "use" || value === "manage") {
    return value;
  }
  throw new MemorySpaceRefusal(
    "memory_access_invalid",
    `The access ${quotedInput(value)} is not one a memory space takes. Give "use" (searched and read) or "manage" (agents may also save to it).`,
  );
}

/** The space a caller names, if it may be attached on its own. */
export function requireAttachableMemorySpace(input: unknown): MemorySpace {
  const space = resolveMemorySpace(input);
  if (!space) {
    const named = typeof input === "string" ? input.trim() : "";
    const waiting = listConnectAgainMemorySpaces().find((candidate) => candidate.id === named);
    if (waiting) {
      throw new MemorySpaceRefusal(
        "memory_connect_again",
        `The memory ${waiting.title} is kept here but not connected yet, so its places cannot change. ${connectAgainStep(waiting)}`,
        { memoryId: waiting.id },
      );
    }
    throw new MemorySpaceRefusal(
      "memory_space_not_found",
      `No memory space is named ${quotedInput(input)}: it was looked up as a registry id, a Memory Space's slug and a connected memory's source id. List the spaces with context_connections action=inspect and name one by its id.`,
    );
  }
  if (space.kind === "instance" && (space.system.space_kind !== "shared" || space.system.owner_agent_id)) {
    const owner = space.system.owner_agent_id;
    throw new MemorySpaceRefusal(
      "memory_space_follows_agent",
      `${space.slug} is ${owner ? `the agent ${owner}'s` : "an agent's"} own Memory Space, which goes where its agent goes and is never attached on its own. Attach the agent instead${owner ? `: context_connections kind=agents agentIds=${JSON.stringify([owner])}` : ""}.`,
      { memoryId: space.id, ...(owner ? { agentId: owner } : {}) },
    );
  }
  return space;
}

function requireProject(projectId: string): void {
  if (!getProject(projectId)) {
    throw new MemorySpaceRefusal(
      "project_not_found",
      `No project has the id ${quotedInput(projectId)}, so the memory space was not attached there. Find the project's id with project_list.`,
      { projectId },
    );
  }
}

/** Attaches the space to one project at this access, or changes its access there. */
export function setProjectMemoryAccess(input: {
  projectId: string;
  memoryId: string;
  linkPolicy: MemoryLinkPolicy;
}): void {
  const space = requireAttachableMemorySpace(input.memoryId);
  const access = requireLinkPolicy(input.linkPolicy);
  requireWithinCap(space, access);
  requireProject(input.projectId);
  const isNew = !listMemoryProjectConnections(space.id).some((link) => link.projectId === input.projectId);
  setProjectMemoryConnection({ projectId: input.projectId, memoryId: space.id, access: storeAccess(access) });
  if (isNew) {
    searchRepositoryOnlyWhenNamed(space, [input.projectId]);
  }
}

/** Takes the space out of one project. True when a link went. */
export function removeProjectMemoryAccess(projectId: string, memoryId: string): boolean {
  const space = requireAttachableMemorySpace(memoryId);
  return deleteProjectMemoryConnection(projectId, space.id);
}

/** The projects the space is attached to directly, each at its access. */
export function memorySpaceProjects(spaceId: string): Array<{ projectId: string; linkPolicy: MemoryLinkPolicy }> {
  return listMemoryProjectConnections(spaceId).map((link) => ({
    projectId: link.projectId,
    linkPolicy: accessOf(link.access),
  }));
}

/**
 * Attaches the space to exactly these projects: the memory accounts' connect
 * step and their tool, which set a connection's places as a whole. With a
 * policy, every project takes it. Without one, each link it already has keeps
 * its own, and a new project takes the policy all its links share, else `use`,
 * so a change of places never raises one. Every project and the cap are
 * checked before anything is written.
 */
export function setMemorySpaceProjects(input: {
  memoryId: string;
  projectIds: readonly string[];
  linkPolicy?: MemoryLinkPolicy;
}): void {
  const space = requireAttachableMemorySpace(input.memoryId);
  const current = memorySpaceProjects(space.id);
  const shared = new Set(current.map((link) => link.linkPolicy));
  const agreed = shared.size === 1 ? [...shared].at(0) : undefined;
  const fresh: MemoryLinkPolicy =
    input.linkPolicy !== undefined ? requireLinkPolicy(input.linkPolicy) : (agreed ?? "use");
  const wanted = [...new Set(input.projectIds)];
  const policyFor = (projectId: string): MemoryLinkPolicy =>
    input.linkPolicy !== undefined
      ? fresh
      : (current.find((link) => link.projectId === projectId)?.linkPolicy ?? fresh);
  for (const projectId of wanted) {
    requireProject(projectId);
    requireWithinCap(space, policyFor(projectId));
  }
  for (const projectId of wanted) {
    setProjectMemoryConnection({ projectId, memoryId: space.id, access: storeAccess(policyFor(projectId)) });
  }
  for (const link of current.filter((entry) => !wanted.includes(entry.projectId))) {
    deleteProjectMemoryConnection(link.projectId, space.id);
  }
  searchRepositoryOnlyWhenNamed(
    space,
    wanted.filter((projectId) => !current.some((link) => link.projectId === projectId)),
  );
}

export function getGlobalMemoryAccess(memoryId: string): { enabled: boolean; linkPolicy: MemoryLinkPolicy } {
  const space = requireAttachableMemorySpace(memoryId);
  const connection = getGlobalMemoryConnection(space.id);
  return { enabled: connection !== null, linkPolicy: connection ? accessOf(connection.access) : "use" };
}

/** Every space used in every project, by registry id. */
export function listGlobalMemoryAccesses(): Map<string, { enabled: true; linkPolicy: MemoryLinkPolicy }> {
  return new Map(
    listGlobalMemoryConnections().map((connection) => [
      connection.memoryId,
      { enabled: true as const, linkPolicy: accessOf(connection.access) },
    ]),
  );
}

type EveryProjectInput = {
  memoryId: string;
  enabled: boolean;
  linkPolicy?: MemoryLinkPolicy;
  confirmGlobalWrite?: boolean;
};

/**
 * Throws what `setGlobalMemoryAccess` would refuse, without writing: a caller
 * that also changes a space's projects asks this first, so a refusal leaves
 * nothing half changed.
 */
export function requireEveryProjectAllowed(input: EveryProjectInput): MemoryLinkPolicy {
  const space = requireAttachableMemorySpace(input.memoryId);
  const access = requireLinkPolicy(input.linkPolicy ?? "use");
  if (!input.enabled) {
    return access;
  }
  requireWithinCap(space, access);
  // The yes is for giving every agent saves, not for keeping what was given:
  // a space already used as manage in every project keeps it without asking again.
  const kept = getGlobalMemoryConnection(space.id)?.access === "knowledge_write";
  const refusal = kept ? null : everyProjectWriteRefusal({ ...input, linkPolicy: access });
  if (refusal) {
    throw refusal;
  }
  return access;
}

/** `manage` in every project lets every agent save to the space, so it needs the caller's explicit yes. */
export function everyProjectWriteRefusal(input: {
  enabled: boolean;
  linkPolicy?: MemoryLinkPolicy;
  confirmGlobalWrite?: boolean;
}): MemorySpaceRefusal | null {
  return input.enabled && input.linkPolicy === "manage" && input.confirmGlobalWrite !== true
    ? new MemorySpaceRefusal(
        "global_write_confirmation_required",
        "Using a memory space as manage in every project lets every agent save to it, so it needs an explicit yes. Ask the operator, then send the same call with confirmGlobalWrite: true, or use it as use.",
      )
    : null;
}

/** Uses the space in every project, or stops. */
export function setGlobalMemoryAccess(input: EveryProjectInput): { enabled: boolean; linkPolicy: MemoryLinkPolicy } {
  const space = requireAttachableMemorySpace(input.memoryId);
  const access = requireEveryProjectAllowed(input);
  if (!input.enabled) {
    deleteGlobalMemoryConnection(space.id);
    return { enabled: false, linkPolicy: "use" };
  }
  const isNew = getGlobalMemoryConnection(space.id) === null;
  const connection = setGlobalMemoryConnection({ memoryId: space.id, access: storeAccess(access) });
  if (isNew) {
    searchRepositoryOnlyWhenNamed(space, space.kind === "repository" ? topLevelProjectIds() : []);
  }
  return { enabled: true, linkPolicy: accessOf(connection.access) };
}
