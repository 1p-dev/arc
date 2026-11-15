import { useMemo } from "react";
import { ADMIN_NAV, filterNavTree, type NavNode } from "@/components/nav/nav-tree";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useProject } from "@/contexts/ProjectContext";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";

/**
 * The Admin tree with its gated rows dropped, as this browser should see it:
 * Advanced and Development from their switches on the Runtime page, Observe
 * while prompt capture is on. One hook, so the Admin menu, the rail, the hub
 * pages and the Overview never disagree about which pages exist.
 */
export function useAdminNavTree(): NavNode[] {
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const { enabled: promptCaptureEnabled } = usePromptCaptureEnabled();
  const { enabled: projectsEnabled } = useProject();
  return useMemo(
    () => filterNavTree(ADMIN_NAV, {
      projects: projectsEnabled,
      concreteProject: true,
      advanced: devMode,
      development: DEVELOPMENT_ENABLED && developmentMode,
      promptCapture: promptCaptureEnabled,
    }),
    [devMode, developmentMode, projectsEnabled, promptCaptureEnabled],
  );
}
