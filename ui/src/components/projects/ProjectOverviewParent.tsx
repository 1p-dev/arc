import { useState } from "react";
import { toast } from "sonner";

import { ProjectParentField } from "@/components/projects/ProjectParentField";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { projectAncestors } from "@/lib/project-tree";
import { projectsMonitor } from "@/monitors/instances";
import { updateProject, type Project } from "@/monitors/projects";

/**
 * The Parent project field on a project's Overview. A change saves at once:
 * the project moves with its sub-projects, touches no files and posts nothing
 * to any chat, so there is nothing to confirm. A refusal from the runtime
 * (too deep, a cycle) is shown as the sentence it sends.
 */
export function ProjectOverviewParent({ project }: { project: Pick<Project, "id" | "name"> }) {
  const gateway = useGateway();
  const { projects } = useProject();
  const [saving, setSaving] = useState(false);
  const parentId = projectAncestors(projects, project.id)[0]?.id ?? null;

  const change = async (nextParentId: string | null) => {
    if (nextParentId === parentId) return;
    setSaving(true);
    try {
      await updateProject(gateway, project.id, { parentId: nextParentId });
      await projectsMonitor.refresh();
      toast.success(nextParentId ? "Parent project updated." : "Project moved to the top level.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update the parent project.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <ProjectParentField
      id="project-parent"
      className="max-w-sm"
      projectId={project.id}
      projectName={project.name}
      value={parentId}
      onChange={(next) => void change(next)}
      disabled={saving}
    />
  );
}
