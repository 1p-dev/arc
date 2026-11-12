import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import EmptyState from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { useProject } from "@/contexts/ProjectContext";

/**
 * The size of every button in the empty state's row, the page's own included:
 * the Button's 44px size, so the row is one height, one padding and one
 * radius, and a finger's target on a phone.
 */
export const EMPTY_STATE_BUTTON_SIZE = "lg" as const;

/**
 * A list's empty state in a project that has none of its items. The page
 * passes the row: its New button where it has one (`makes`), then Add
 * existing (`useAddExisting`), each in `EMPTY_STATE_BUTTON_SIZE`. Switch to
 * Default Project and the Add... that left for the Project page are gone
 * (operator, 2026-11-12). In All projects it asks for a project instead.
 */
export function ProjectScopedEmptyState({
  noun,
  icon,
  actions,
  makes = false,
}: {
  noun: string;
  icon: LucideIcon;
  actions: ReactNode;
  /** The row leads with the page's New button. */
  makes?: boolean;
}) {
  const { enabled, allProjects, setAllProjects } = useProject();
  const allProjectsActive = enabled && allProjects;
  return (
    <div>
      <EmptyState
        icon={icon}
        title={allProjectsActive ? `No ${noun} across projects` : `No ${noun} in this project`}
        description={allProjectsActive
          ? `Choose a project to add or manage ${noun}.`
          : makes
            ? `Make one, or add existing ${noun} to this project.`
            : `Add existing ${noun} to this project.`}
      />
      <div className="-mt-8 flex flex-wrap items-center justify-center gap-2 pb-10">
        {allProjectsActive ? (
          <Button size={EMPTY_STATE_BUTTON_SIZE} onClick={() => setAllProjects(false)}>
            Choose a project
          </Button>
        ) : actions}
      </div>
    </div>
  );
}
