import { AgentRow } from "./AgentRow";
import { DashboardStatusRow } from "./DashboardStatusRow";
import { RecentChatsList } from "./RecentChatsList";
import { RecentJobsList } from "./RecentJobsList";
import { MemorySleepFaults } from "./MemorySleepFaults";
import { EngramCoordinatorAlert } from "./EngramCoordinatorAlert";
import { useAutomationsFeed } from "@/hooks/useAutomationsFeed";
import { useProject } from "@/contexts/ProjectContext";

/**
 * DashboardHome composes the main operator dashboard.
 *
 * Layout:
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  Branding + live project and system status              │
 *   ├─────────────────────────────────────────────────────────┤
 *   │  Agents (horizontal scrollable strip)                   │
 *   ├──────────────────────────┬──────────────────────────────┤
 *   │  Recent chats            │  Recent automations          │
 *   └──────────────────────────┴──────────────────────────────┘
 *
 * Mounted by `Index.tsx` as the empty-home state so visiting `/`
 * shows operator-level overview rather than just an empty composer.
 *
 * Width is the full viewport width with side padding. Any fixed cap left a
 * dead band on the right on wide monitors.
 */
export function DashboardHome() {
  const { enabled: projectsEnabled, ready, lastProjectId } = useProject();
  // The Dashboard is a later all-projects migration surface. Until that phase,
  // retain its existing concrete-project feed even when another page has put
  // the global selector in All projects mode.
  const automations = useAutomationsFeed("overview", {
    ready,
    projectId: projectsEnabled ? lastProjectId : undefined,
    allProjects: false,
  });

  return (
    <div className="w-full space-y-8 px-[var(--page-gutter)] pb-8">
      <DashboardStatusRow feed={automations} />
      <EngramCoordinatorAlert />
      <MemorySleepFaults />
      <AgentRow />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <RecentChatsList limit={6} />
        <RecentJobsList limit={6} feed={automations} />
      </div>
    </div>
  );
}

export default DashboardHome;
