import { useMemo } from "react";
import { Minus } from "lucide-react";

import { ProjectPicker } from "@/components/ProjectPicker";
import { Label } from "@/components/ui/label";
import { useProject } from "@/contexts/ProjectContext";
import { projectAncestors, projectChildren, validParentOptions } from "@/lib/project-tree";
import { projectParentHint } from "@/components/projects/project-parent-hint";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

/** The picker's value for "no parent": the project sits at the top level. */
const NO_PARENT = "__no_parent__";

/**
 * "Parent project": the shared picker, offering only the projects that keep
 * the tree within its depth (`validParentOptions`), with "No parent" for the
 * top level. Used by the New project dialog and the project's Overview. Absent
 * for Default Project, which can neither have a parent nor be one, on a
 * runtime without project parents, and where no project could be the parent.
 */
export function ProjectParentField({
  id,
  projectId,
  projectName,
  value,
  onChange,
  disabled = false,
  className,
}: {
  id: string;
  /** The project being edited, or null for one being created. */
  projectId: string | null;
  projectName: string;
  value: string | null;
  onChange: (parentId: string | null) => void;
  disabled?: boolean;
  className?: string;
}) {
  const { projects, maxProjectDepth } = useProject();
  const options = useMemo(
    () => validParentOptions(projects, projectId, maxProjectDepth),
    [maxProjectDepth, projectId, projects],
  );
  const parent = value ? projects.find((project) => project.id === value) : undefined;
  if (projectId === DEFAULT_PROJECT_ID || !(maxProjectDepth >= 2)) return null;
  if (options.length === 0 && !parent) return null;

  const lineage = parent
    ? [parent.name, ...projectAncestors(projects, parent.id).map((ancestor) => ancestor.name)]
    : [];
  const hasChildren = projectId !== null && projectChildren(projects, projectId).length > 0;

  return (
    <div className={className}>
      <Label htmlFor={id}>Parent project</Label>
      <ProjectPicker
        id={id}
        projects={options}
        value={parent ? parent.id : NO_PARENT}
        onChange={(next) => onChange(next === NO_PARENT ? null : next)}
        disabled={disabled}
        ariaLabel={`Parent project: ${parent ? parent.name : "No parent"}`}
        specialOption={{ value: NO_PARENT, label: "No parent", icon: Minus }}
        triggerClassName="mt-2"
      />
      <p className="mt-1.5 text-xs text-muted-foreground">
        {projectParentHint({ projectName, lineage, hasChildren })}
      </p>
    </div>
  );
}
