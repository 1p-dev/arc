import type { LucideIcon } from "lucide-react";
import { useNavigate } from "react-router-dom";
import EmptyState from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { useProject } from "@/contexts/ProjectContext";
import { projectEntityManageRoute } from "@/lib/project-routes";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";

export function ProjectScopedEmptyState({ noun, icon }: { noun: string; icon: LucideIcon }) {
  const navigate = useNavigate();
  const { selectedProjectId, setSelectedProjectId } = useProject();
  return (
    <div>
      <EmptyState icon={icon} title={`No ${noun} in this project`} description="Add existing items to this project or switch projects." />
      <div className="-mt-8 flex justify-center gap-2 pb-10">
        <Button size="sm" onClick={() => navigate(projectEntityManageRoute("agent"))}>Add...</Button>
        {selectedProjectId !== DEFAULT_PROJECT_ID ? (
          <Button size="sm" variant="outline" onClick={() => setSelectedProjectId(DEFAULT_PROJECT_ID)}>Switch to {DEFAULT_PROJECT_NAME}</Button>
        ) : null}
      </div>
    </div>
  );
}
