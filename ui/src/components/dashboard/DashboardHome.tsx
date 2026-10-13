import { useMemo } from "react";
import { DashboardStatusRow } from "./DashboardStatusRow";
import { MemorySleepFaults } from "./MemorySleepFaults";
import { EngramCoordinatorAlert } from "./EngramCoordinatorAlert";
import { DeadProviderAlert } from "./DeadProviderAlert";
import { RunningNow } from "./RunningNow";
import { RecentRuns } from "./RecentRuns";
import { useAutomationsFeed } from "@/hooks/useAutomationsFeed";
import { useProject } from "@/contexts/ProjectContext";

/**
 * DashboardHome composes the main operator dashboard.
 *
 * Layout:
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  Branding + live project and system status              │
 *   ├─────────────────────────────────────────────────────────┤
 *   │  Attention notices (providers, engram, memory sleep)    │
 *   ├─────────────────────────────────────────────────────────┤
 *   │  Running now: agents, jobs, flows, scheduled tasks      │
 *   ├─────────────────────────────────────────────────────────┤
 *   │  Last 24 hours: jobs, flows, scheduled tasks            │
 *   └─────────────────────────────────────────────────────────┘
 *
 * The two tables share one row design (`RunTable.tsx`) and one progress model
 * (`run-rows.ts`). Width is the full viewport width with side padding. Any
 * fixed cap left a dead band on the right on wide monitors.
 */
export function DashboardHome() {
  const { enabled: projectsEnabled, ready, allProjects, scopeProjectId } = useProject();
  const scope = {
    ready,
    projectId: scopeProjectId,
    allProjects: projectsEnabled && allProjects,
  };
  const automations = useAutomationsFeed("active", scope);
  // Scheduled runs are not on the event stream, so the history refreshes when
  // the set of live automations changes (a run finishing leaves the set).
  const liveKey = useMemo(
    () => automations.cards.map((card) => card.id).sort().join("|"),
    [automations.cards],
  );

  return (
    <div className="w-full space-y-8 px-[var(--page-gutter)] pb-8">
      <DashboardStatusRow feed={automations} />
      <DeadProviderAlert />
      <EngramCoordinatorAlert />
      <MemorySleepFaults />
      <RunningNow feed={automations} projectId={scope.projectId} />
      <RecentRuns scope={{ ...scope, refreshKey: liveKey }} />
    </div>
  );
}

export default DashboardHome;
