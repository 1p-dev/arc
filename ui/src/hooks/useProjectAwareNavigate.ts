import { useCallback } from "react";
import { useNavigate, type NavigateOptions, type To } from "react-router-dom";

import { useProject } from "@/contexts/ProjectContext";

export function useProjectAwareNavigate(): (
  to: To,
  projectId?: string,
  options?: NavigateOptions,
) => void {
  const navigate = useNavigate();
  const selectProject = useSelectProjectForNavigation();

  return useCallback(
    (to: To, projectId?: string, options?: NavigateOptions) => {
      selectProject(projectId);
      navigate(to, options);
    },
    [navigate, selectProject],
  );
}

export function useSelectProjectForNavigation(): (projectId?: string) => void {
  const { enabled, selectedProjectId, setSelectedProjectId } = useProject();

  return useCallback(
    (projectId?: string) => {
      if (enabled && projectId && projectId !== selectedProjectId) {
        setSelectedProjectId(projectId);
      }
    },
    [enabled, selectedProjectId, setSelectedProjectId],
  );
}
