import type { ProjectMembership } from "@/hooks/useProjectLinks";
import type { MemorySystemRow } from "@/monitors/memory-systems";
import { projectResourceMatchesProject } from "@/lib/project-resource-scope";

export function memorySystemMatchesProject(
  system: MemorySystemRow,
  memoryMembership: ProjectMembership | null,
  agentMembership: ProjectMembership | null,
  projectId: string,
): boolean {
  return projectResourceMatchesProject({
    // Project links name a memory space by its registry id, its memory_id.
    resourceId: system.memory_id,
    resourceMembership: memoryMembership,
    ownerAgentId: system.space_kind === "agent" ? system.owner_agent_id : null,
    agentMembership,
    projectId,
    global: system.global_access?.enabled === true,
  });
}
