import type { LucideIcon } from "lucide-react";
import { useNavigate } from "react-router-dom";
import EmptyState from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { useProject } from "@/contexts/ProjectContext";
import {
  PROJECT_AGENTS_ROUTE,
  projectEntityManageRoute,
  projectKnowledgeRoute,
} from "@/lib/project-routes";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";

export function ProjectScopedEmptyState({ noun, icon }: { noun: string; icon: LucideIcon }) {
  const navigate = useNavigate();
  const {
    enabled,
    allProjects,
    lastProjectId,
    setAllProjects,
    setSelectedProjectId,
  } = useProject();
  const allProjectsActive = enabled && allProjects;
  const addRoute =
    noun === "agents"
      ? PROJECT_AGENTS_ROUTE
      : noun === "workspaces"
        ? projectKnowledgeRoute("workspaces")
        : noun === "memories"
          ? projectKnowledgeRoute("memory-spaces")
          : noun === "teams"
            ? projectEntityManageRoute("team")
            : projectEntityManageRoute("job");
  return (
    <div>
      <EmptyState
        icon={icon}
        title={allProjectsActive ? `No ${noun} across projects` : `No ${noun} in this project`}
        description={allProjectsActive
          ? `Choose a project to add or manage ${noun}.`
          : "Add existing items to this project or switch projects."}
      />
      <div className="-mt-8 flex justify-center gap-2 pb-10">
        {allProjectsActive ? (
          <Button className="min-h-11" onClick={() => setAllProjects(false)}>
            Choose a project
          </Button>
        ) : (
          <Button className="min-h-11" onClick={() => navigate(addRoute)}>
            Add…
          </Button>
        )}
        {!allProjectsActive && lastProjectId !== DEFAULT_PROJECT_ID ? (
          <Button size="sm" variant="outline" onClick={() => setSelectedProjectId(DEFAULT_PROJECT_ID)}>Switch to {DEFAULT_PROJECT_NAME}</Button>
        ) : null}
      </div>
    </div>
  );
}
