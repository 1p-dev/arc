import { listProjectsForEntity } from "../projects/store.js";
import type { MemorySystemRow } from "./memory-systems.js";

export type MemorySpaceProjectAssociation = { id: string; name: string };

/**
 * The projects a Memory Space belongs to. An agent's own space goes where its
 * owner agent goes; any other space belongs where it is linked. The two never
 * both apply: a link on an agent's own space is refused
 * (`requireAttachableMemorySpace`). Sorted by project id, one entry each.
 */
export function memorySpaceProjectAssociations(
  row: Pick<MemorySystemRow, "memory_id" | "space_kind" | "owner_agent_id">,
): MemorySpaceProjectAssociation[] {
  // Links name the space by its registry id, its `memory_id`.
  const projects =
    row.space_kind === "agent" && row.owner_agent_id
      ? listProjectsForEntity("agent", row.owner_agent_id)
      : listProjectsForEntity("memory", row.memory_id);
  return [...new Map(projects.map((project) => [project.id, project])).values()]
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .map(({ id, name }) => ({ id, name }));
}
