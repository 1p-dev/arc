import { useMemo } from "react";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { filterNavTree, type NavNode } from "@/components/nav/nav-tree";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useProject } from "@/contexts/ProjectContext";
import { useActiveFlowRunCount } from "@/hooks/useFlowRuns";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";
import { sidebarNavItemsForPresentation } from "./nav-items";

/** The menu's pages that this install shows here, New chat aside, and the counts that stand beside two of them. */
export function useSidebarNavTree(presentation: "desktop" | "drawer", pageNodes: NavNode[] = []) {
  const activeFlowRuns = useActiveFlowRunCount();
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const showDevelopmentMenu = DEVELOPMENT_ENABLED && developmentMode;
  const { enabled: promptCaptureEnabled } = usePromptCaptureEnabled();
  const { enabled: projectsEnabled, allProjects } = useProject();
  const concreteProjectAvailable = !projectsEnabled || !allProjects;

  const visibleNavItems = useMemo(() => sidebarNavItemsForPresentation(presentation), [presentation]);

  const nav = useMemo(
    () => filterNavTree(visibleNavItems, {
      projects: projectsEnabled,
      concreteProject: concreteProjectAvailable,
      advanced: devMode,
      development: showDevelopmentMenu,
      promptCapture: promptCaptureEnabled,
    }).filter((node) => node.to !== "/"),
    [concreteProjectAvailable, devMode, projectsEnabled, promptCaptureEnabled, showDevelopmentMenu, visibleNavItems],
  );

  const navTree = useMemo(() => nav.concat(pageNodes), [nav, pageNodes]);

  // The Inbox's badge is the corner's tray icon's, from the one Inbox provider.
  const inboxBadge = useInboxSourcesOptional()?.badge ?? null;
  const navBadgeCounts = useMemo(
    () => ({ activeFlowRuns }),
    [activeFlowRuns],
  );

  return { visibleNavItems, nav, navTree, navBadgeCounts, inboxBadge, activeFlowRuns };
}
