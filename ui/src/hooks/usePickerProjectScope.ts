import { useMemo } from "react";
import { usePresentation } from "@/contexts/PresentationContext";
import { useProject } from "@/contexts/ProjectContext";
import type { InboxScope } from "@/gateway/inboxApi";
import { resolveSidebarAllProjects, useSidebarProjectScope } from "@/lib/sidebar-project-scope";

/** Project scope shown by the sidebar/ribbon picker (keeps `/` "New chat in" apart from the Inbox). */
export function usePickerProjectScope(options?: {
  forceAllProjects?: boolean;
  disabledFallback?: "lastProject" | "all";
}): { ready: boolean; scope: InboxScope; scopeKey: string } {
  const { enabled: projectsEnabled, ready, allProjects, scopeProjectId, lastProjectId } = useProject();
  const sidebarScopeMode = useSidebarProjectScope();
  const isSidekick = Boolean(usePresentation().sidebar);
  const forceAll = Boolean(options?.forceAllProjects);
  const disabledFallback = options?.disabledFallback ?? "lastProject";
  const scope = useMemo<InboxScope>(() => {
    if (!ready) return { allProjects: false, projectId: null };
    if (forceAll || (!projectsEnabled && disabledFallback === "all")) return { allProjects: true, projectId: null };
    if (!projectsEnabled) return { allProjects: false, projectId: lastProjectId ?? null };
    const pickerAll = resolveSidebarAllProjects({ projectsEnabled, contextAllProjects: allProjects, sidebarScopeMode, isSidekick });
    return pickerAll ? { allProjects: true, projectId: null } : { allProjects: false, projectId: scopeProjectId ?? null };
  }, [allProjects, disabledFallback, forceAll, isSidekick, lastProjectId, projectsEnabled, ready, scopeProjectId, sidebarScopeMode]);
  return { ready, scope, scopeKey: scope.allProjects ? "all" : `project:${scope.projectId ?? ""}` };
}
