/* eslint-disable react-refresh/only-export-components */
import { useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ExportScope } from "@/gateway/backupApi";

export function useProjectExportScope(): [ExportScope, (scope: ExportScope) => void] {
  const { selectedProjectId } = useProject();
  return useState<ExportScope>(() => ({ kind: "project", projectId: selectedProjectId }));
}

export function ProjectScopePicker({
  scope,
  onChange,
}: {
  scope: ExportScope;
  onChange: (scope: ExportScope) => void;
}) {
  const { projects } = useProject();
  const value = scope.kind === "allProjects" ? "__all__" : scope.kind === "project" ? scope.projectId : "";
  return (
    <div className="space-y-1.5 mb-4">
      <Label className="text-xs">Project scope</Label>
      <Select
        value={value}
        onValueChange={(next) => onChange(
          next === "__all__" ? { kind: "allProjects" } : { kind: "project", projectId: next },
        )}
      >
        <SelectTrigger className="w-full sm:w-72">
          <SelectValue placeholder="Choose a project" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__all__">All projects</SelectItem>
          {projects.map((project) => (
            <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function scopeKey(scope: ExportScope): string {
  return scope.kind === "project" ? `project:${scope.projectId}` : scope.kind;
}

export function useScopedSelection(
  scope: ExportScope,
): [Set<string>, (next: Set<string>) => void] {
  const key = scopeKey(scope);
  const [state, setState] = useState<{ key: string; selected: Set<string> }>(() => ({
    key,
    selected: new Set(),
  }));
  if (state.key !== key) setState({ key, selected: new Set() });
  const selected = state.key === key ? state.selected : new Set<string>();
  return [selected, (next) => setState({ key, selected: next })];
}
