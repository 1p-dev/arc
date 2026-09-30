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
    </div>
  );
}

export function scopeKey(scope: ExportScope): string {
  return scope.kind === "project" ? `project:${scope.projectId}` : scope.kind;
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
