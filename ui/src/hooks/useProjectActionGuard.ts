import { useProject } from "@/contexts/ProjectContext";

export const PROJECT_CREATE_DISABLED_REASON = "Choose a project to create one";
export const PROJECT_ACTION_DISABLED_REASON = "Pick a single project first";

export type ProjectActionKind = "create" | "write";

export function useProjectActionGuard(kind: ProjectActionKind = "write") {
  const { enabled, allProjects, ready } = useProject();
  const disabled = enabled && (ready === false || allProjects);
  return {
    disabled,
    reason: disabled && ready !== false
      ? kind === "create"
        ? PROJECT_CREATE_DISABLED_REASON
        : PROJECT_ACTION_DISABLED_REASON
      : null,
  } as const;
}
