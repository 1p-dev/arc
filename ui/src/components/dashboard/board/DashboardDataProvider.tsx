import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { PageItem } from "@/components/pages/page-types";
import { useProject } from "@/contexts/ProjectContext";
import { useActiveAgentConversations } from "@/hooks/useActiveAgentConversations";
import { useAutomationsFeed, type AutomationsFeed, type AutomationsFeedScope } from "@/hooks/useAutomationsFeed";
import { useRecentRuns, type RecentRuns } from "@/hooks/useRecentRuns";

export type SharedDashboardData = {
  scope: AutomationsFeedScope;
  automations: AutomationsFeed;
  activeAgents: ReturnType<typeof useActiveAgentConversations>;
  recentRuns: RecentRuns;
  dashboardItems?: readonly PageItem[];
};

const DashboardDataContext = createContext<SharedDashboardData | null>(null);

/** Shares live Dashboard feeds and tab items across Board and Running tabs with zero duplicate RPCs. */
export function DashboardDataProvider({
  dashboardItems,
  children,
}: {
  dashboardItems?: readonly PageItem[];
  children: ReactNode;
}) {
  const { enabled: projectsEnabled, ready, allProjects, scopeProjectId } = useProject();
  const scope = useMemo<AutomationsFeedScope>(
    () => ({ ready, projectId: scopeProjectId, allProjects: projectsEnabled && allProjects }),
    [ready, scopeProjectId, projectsEnabled, allProjects],
  );
  const automations = useAutomationsFeed("active", scope);
  const activeAgents = useActiveAgentConversations();
  const liveKey = useMemo(
    () => automations.cards.map((c) => c.id).sort().join("|"),
    [automations.cards],
  );
  const recentRuns = useRecentRuns({ ...scope, refreshKey: liveKey });

  const value = useMemo<SharedDashboardData>(
    () => ({ scope, automations, activeAgents, recentRuns, dashboardItems }),
    [scope, automations, activeAgents, recentRuns, dashboardItems],
  );

  return <DashboardDataContext.Provider value={value}>{children}</DashboardDataContext.Provider>;
}

export function useSharedDashboardData(): SharedDashboardData | null {
  return useContext(DashboardDataContext);
}
