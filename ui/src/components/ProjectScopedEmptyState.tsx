import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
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

/**
 * The size of every button in the empty state's row, the page's own included:
 * the Button's 44px size, so the row is one height, one padding and one
 * radius, and a finger's target on a phone.
 */
export const EMPTY_STATE_BUTTON_SIZE = "lg" as const;

/**
 * A list's empty state in a project that has none of its items: add existing
 * ones to the project, or switch to the Default Project; in All projects,
 * choose a project. A page that makes and adds its items in place passes its
 * own `actions` (Teams: New team and Add existing...), which take the row's
 * place, in `EMPTY_STATE_BUTTON_SIZE`.
 */
export function ProjectScopedEmptyState({ noun, icon, actions }: { noun: string; icon: LucideIcon; actions?: ReactNode }) {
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
          : projectEntityManageRoute("job");
  return (
    <div>
      <EmptyState
        icon={icon}
        title={allProjectsActive ? `No ${noun} across projects` : `No ${noun} in this project`}
        description={allProjectsActive
          ? `Choose a project to add or manage ${noun}.`
          : actions
            ? `Make one, or add existing ${noun} to this project.`
            : "Add existing items to this project or switch projects."}
      />
      <div className="-mt-8 flex flex-wrap items-center justify-center gap-2 pb-10">
        {allProjectsActive ? (
          <Button size={EMPTY_STATE_BUTTON_SIZE} onClick={() => setAllProjects(false)}>
            Choose a project
          </Button>
        ) : actions ?? (
          <>
            <Button size={EMPTY_STATE_BUTTON_SIZE} onClick={() => navigate(addRoute)}>
              Add…
            </Button>
            {lastProjectId !== DEFAULT_PROJECT_ID ? (
              <Button size={EMPTY_STATE_BUTTON_SIZE} variant="outline" onClick={() => setSelectedProjectId(DEFAULT_PROJECT_ID)}>
                Switch to {DEFAULT_PROJECT_NAME}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
