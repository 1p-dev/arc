import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import EmptyState from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { useProject } from "@/contexts/ProjectContext";
import { cn } from "@/lib/utils";
import {
  PROJECT_AGENTS_ROUTE,
  projectEntityManageRoute,
  projectKnowledgeRoute,
} from "@/lib/project-routes";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";

/**
 * A list's empty state in a project that has none of its items: add existing
 * ones to the project, or switch to the Default Project; in All projects,
 * choose a project. A page that can make an item in place passes `action`
 * (Teams: New team), which then leads, with adding existing ones after it.
 */
export function ProjectScopedEmptyState({ noun, icon, action }: { noun: string; icon: LucideIcon; action?: ReactNode }) {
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
          : action
            ? `Make one, add existing ${noun} to this project, or switch projects.`
            : "Add existing items to this project or switch projects."}
      />
      {/* Three buttons can be wider than a phone, so with an action the row wraps. */}
      <div className={cn("-mt-8 flex justify-center gap-2 pb-10", action ? "flex-wrap" : null)}>
        {allProjectsActive ? (
          <Button className="min-h-11" onClick={() => setAllProjects(false)}>
            Choose a project
          </Button>
        ) : action ? (
          <>
            {action}
            <Button variant="outline" className="min-h-11" onClick={() => navigate(addRoute)}>
              Add existing…
            </Button>
          </>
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
