import { Loader2 } from "lucide-react";

import { RUN_TABLE_ROW_HOVER } from "@/components/dashboard/run-table-grid";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { projectTreeIndentClass } from "@/components/projects/project-tree-indent";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME, type Project } from "@/monitors/projects";

/** The surface card a Projects tab draws on, for its list and for the states that stand in for one. */
export const ENTITY_PROJECTS_CARD_CLASS = "rounded-xl bg-card shadow-surface";
/**
 * The list itself: the card with its rows parted by hairlines, as the agent's
 * Skills list is. The card does not clip (a list of any length), so its first
 * and last rows carry its corners.
 */
export const ENTITY_PROJECTS_LIST_CLASS = `${ENTITY_PROJECTS_CARD_CLASS} divide-y divide-border`;

const ROW =
  "flex min-h-14 items-center gap-3 px-4 py-2.5 transition-colors first:rounded-t-xl last:rounded-b-xl [content-visibility:auto] [contain-intrinsic-size:0_56px]";

/**
 * One project in a Projects tab: the tick (or the one choice, for a thing
 * with a single project), the project's picture, its name and the line under
 * it. The whole row is the control's label, so a press anywhere on it ticks
 * or unticks the project. A row that cannot change says so in words and reads
 * in the muted tone; the reason is its title. A row listed out of its tree
 * (under the assigned filter) says where it sits at the start of that line.
 */
export function EntityProjectRow({
  project,
  depth,
  path,
  control,
  checked,
  disabled,
  locked,
  soleDefault,
  pending,
  lockedReason,
  onCheckedChange,
}: {
  project: Project;
  depth: number;
  /** Where the project sits ("Northwind Holding › Europe"), for a row drawn out of its tree. */
  path?: string;
  control: "checkbox" | "radio";
  checked: boolean;
  /** Another project's change is being written. The row being written stays enabled, so it keeps the keyboard's focus. */
  disabled: boolean;
  locked: boolean;
  /** The Default Project as the only project left: it goes when another is ticked. */
  soleDefault: boolean;
  pending: boolean;
  lockedReason: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      data-project-tree-depth={depth}
      className={cn(
        ROW,
        projectTreeIndentClass(depth, "list"),
        locked ? "cursor-not-allowed" : cn(soleDefault ? "cursor-default" : "cursor-pointer", RUN_TABLE_ROW_HOVER),
      )}
      title={
        locked
          ? lockedReason
          : soleDefault
            ? `Assign another project before removing ${DEFAULT_PROJECT_NAME}.`
            : undefined
      }
    >
      {control === "radio" ? (
        <RadioGroupItem value={project.id} disabled={disabled || locked} aria-label={project.name} />
      ) : (
        <Checkbox
          checked={checked}
          disabled={disabled || soleDefault || locked}
          onCheckedChange={(value) => onCheckedChange(value === true)}
          aria-label={project.name}
          // An empty box has to read as a box on a long list of them: the input hairline alone is too faint on a card.
          className="data-[state=unchecked]:border-muted-foreground/60"
        />
      )}
      <ProjectAvatar project={project} size="panel" className="h-8 w-8 bg-muted text-xs" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className={cn("truncate text-sm font-medium", locked ? "text-muted-foreground" : "text-foreground")}>
            {project.name}
          </span>
          {project.id === DEFAULT_PROJECT_ID && project.name !== DEFAULT_PROJECT_NAME ? (
            <Badge variant="secondary" className="shrink-0">
              {DEFAULT_PROJECT_NAME}
            </Badge>
          ) : null}
        </span>
        {path || project.description ? (
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {path ? `In ${path}` : null}
            {path && project.description ? " · " : null}
            {project.description}
          </span>
        ) : null}
      </span>
      {locked ? (
        <Badge variant="outline" className="shrink-0 text-muted-foreground">
          Locked
        </Badge>
      ) : pending ? (
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
      ) : null}
    </label>
  );
}
