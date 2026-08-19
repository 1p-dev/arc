import { useCallback } from "react";
import { parsePath, useNavigate, type NavigateOptions, type To } from "react-router-dom";

import { useProject } from "@/contexts/ProjectContext";
import { isChatSessionPath } from "@/lib/chat-routes";

export function useProjectAwareNavigate(): (
  to: To,
  projectId?: string,
  options?: NavigateOptions,
) => void {
  const navigate = useNavigate();
  const selectProject = useSelectProjectForNavigation();
  const { allProjects } = useProject();

  return useCallback(
    (to: To, projectId?: string, options?: NavigateOptions) => {
      const pathname = typeof to === "string" ? parsePath(to).pathname : to.pathname;
      if (!(allProjects && pathname && isChatSessionPath(pathname))) {
        selectProject(projectId);
      }
      navigate(to, options);
    },
    [allProjects, navigate, selectProject],
  );
}

export function useSelectProjectForNavigation(): (projectId?: string) => void {
  const { enabled, scopeProjectId, setSelectedProjectId } = useProject();

  return useCallback(
    (projectId?: string) => {
      if (enabled && projectId && projectId !== scopeProjectId) {
        setSelectedProjectId(projectId);
      }
    },
    [enabled, scopeProjectId, setSelectedProjectId],
  );
}
