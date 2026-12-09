/* eslint-disable react-refresh/only-export-components */
import { useId, useState } from "react";
import { ProjectPicker } from "@/components/ProjectPicker";
import { useProject } from "@/contexts/ProjectContext";
import type { ExportScope } from "@/gateway/backupApi";
import { NOTHING_SELECTED, type PickerSelection } from "./selection";

const ALL_PROJECTS = "__all__";

export function useProjectExportScope(): [ExportScope, (scope: ExportScope) => void] {
  const { selectedProjectId } = useProject();
  return useState<ExportScope>(() => ({ kind: "project", projectId: selectedProjectId }));
}

/** Which project an export reads from: the site's `ProjectPicker` with an "All projects" row. */
export function ProjectScopePicker({
  scope,
  onChange,
}: {
  scope: ExportScope;
  onChange: (scope: ExportScope) => void;
}) {
  const { projects } = useProject();
  const labelId = useId();
  const value = scope.kind === "allProjects" ? ALL_PROJECTS : scope.kind === "project" ? scope.projectId : undefined;
  const home = homeWorkspaceNote(scope, projects);
  return (
    <div role="group" aria-labelledby={labelId} className="mb-4 space-y-1.5">
      <div id={labelId} className="text-xs font-medium">Project scope</div>
      <ProjectPicker
        projects={projects}
        value={value}
        onChange={(next) => onChange(next === ALL_PROJECTS ? { kind: "allProjects" } : { kind: "project", projectId: next })}
        specialOption={{ value: ALL_PROJECTS, label: "All projects" }}
        triggerClassName="sm:w-72"
      />
      {home ? <p className="text-xs text-muted-foreground" data-project-home-note>{home}</p> : null}
    </div>
  );
}

/**
 * What an export from this scope carries besides what is ticked: the home
 * Workspace of each project it touches, as its record only (empty) unless it
 * is ticked, since a project the restore creates needs its home. The export's
 * row names it afterwards.
 */
export function homeWorkspaceNote(
  scope: ExportScope,
  projects: ReadonlyArray<{ id: string; name: string; defaultWorkspaceId?: string | null }>,
): string | null {
  if (scope.kind === "allProjects") {
    return "Each project the chosen items belong to also brings its home Workspace, empty unless you tick it.";
  }
  if (scope.kind !== "project") {
    return null;
  }
  const project = projects.find((candidate) => candidate.id === scope.projectId);
  return project?.defaultWorkspaceId
    ? `Anything exported from ${project.name} also brings its home Workspace, empty unless you tick it: a project the restore creates needs its home.`
    : null;
}

export function scopeKey(scope: ExportScope): string {
  if (scope.kind === "project") {
    return `project:${scope.projectId}`;
  }
  if (scope.kind === "projects") {
    return `projects:${scope.projectIds.join(",")}`;
  }
  return scope.kind;
}

/** A picker selection that clears when the scope changes, during render. */
export function useScopedSelection(scope: ExportScope): [PickerSelection, (next: PickerSelection) => void] {
  const key = scopeKey(scope);
  const [state, setState] = useState<{ key: string; selection: PickerSelection }>(() => ({
    key,
    selection: NOTHING_SELECTED,
  }));
  if (state.key !== key) setState({ key, selection: NOTHING_SELECTED });
  const selection = state.key === key ? state.selection : NOTHING_SELECTED;
  return [selection, (next) => setState({ key, selection: next })];
}
