import { isEntityInProject, type ProjectMembership } from "@/hooks/useProjectLinks";

export function projectResourceMatchesProject(input: {
  resourceId: string;
  resourceMembership: ProjectMembership | null;
  ownerAgentId?: string | null;
  agentMembership?: ProjectMembership | null;
  projectId: string;
  global?: boolean;
}): boolean {
  if (input.global) return true;
  if (input.ownerAgentId) {
    return isEntityInProject(
      input.agentMembership ?? null,
      input.ownerAgentId,
      input.projectId,
    );
  }
  return isEntityInProject(
    input.resourceMembership,
    input.resourceId,
    input.projectId,
  );
}
