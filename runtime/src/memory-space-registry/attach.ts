/**
 * The one attach path (private-repo/1p/plans/memory-space-providers/
 * sections/10-one-registry-of-memory-spaces.md, "One attach path"): attaching
 * any memory space to a project, detaching it, its access there, using it in
 * every project, and whether a project searches it automatically. The Knowledge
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
 * names it by its registry id.
 */

import {
  updateKnowledgeInheritance,
  type KnowledgeInheritanceUpdateResult,
} from "../projects/knowledge-inheritance-update.js";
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
import { MemorySpaceRefusal } from "./refusal.js";
import { resolveMemorySpace, type MemorySpace } from "./registry.js";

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
  throw new MemorySpaceRefusal("memory_access_invalid", `invalid Memory link policy: ${String(value)}`);
}

/** The space a caller names, if it may be attached on its own. */
export function requireAttachableMemorySpace(input: unknown): MemorySpace {
  const space = resolveMemorySpace(input);
  if (!space) {
    throw new MemorySpaceRefusal("memory_space_not_found", `memory system not found: ${String(input)}`);
  }
  if (space.kind === "instance" && (space.system.space_kind !== "shared" || space.system.owner_agent_id)) {
    throw new MemorySpaceRefusal(
      "memory_space_follows_agent",
      `agent primary Memory Space cannot be scoped separately: ${space.slug}`,
      { memoryId: space.id },
    );
  }
  return space;
}

function requireProject(projectId: string): void {
  if (!getProject(projectId)) {
    throw new MemorySpaceRefusal("project_not_found", `No project with the id ${projectId}.`);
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
  setProjectMemoryConnection({ projectId: input.projectId, memoryId: space.id, access: storeAccess(access) });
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
  const fresh: MemoryLinkPolicy =
    input.linkPolicy !== undefined
      ? requireLinkPolicy(input.linkPolicy)
      : shared.size === 1
        ? ([...shared][0] as MemoryLinkPolicy)
        : "use";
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
  const refusal = everyProjectWriteRefusal({ ...input, linkPolicy: access });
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
        "global Memory write requires explicit confirmation because every agent can contribute",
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
  const connection = setGlobalMemoryConnection({ memoryId: space.id, access: storeAccess(access) });
  return { enabled: true, linkPolicy: accessOf(connection.access) };
}

/**
 * Whether a project's searches reach the space by themselves (`auto`) or only
 * when a call names it (`named`): for a space attached there, reached from a
 * project above, or used in every project.
 */
export function setMemorySpaceSearchMode(input: {
  memoryId: string;
  projectId: string;
  searchMode: "auto" | "named";
}): KnowledgeInheritanceUpdateResult {
  const space = requireAttachableMemorySpace(input.memoryId);
  return updateKnowledgeInheritance({
    projectId: input.projectId,
    itemType: "memory",
    itemId: space.id,
    searchMode: input.searchMode,
  });
}
