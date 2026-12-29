import { useMemo } from "react";
import { DashboardStatusRow } from "./DashboardStatusRow";
import { MemorySleepFaults } from "./MemorySleepFaults";
import { EngramCoordinatorAlert } from "./EngramCoordinatorAlert";
import { DeadProviderAlert } from "./DeadProviderAlert";
import { RunList } from "./RunList";
import { useSharedDashboardData } from "./board/DashboardDataProvider";
import { useAutomationsFeed, type AutomationsFeed, type AutomationsFeedScope } from "@/hooks/useAutomationsFeed";
import { useProject } from "@/contexts/ProjectContext";

/**
 * DashboardHome composes the main operator dashboard.
 *
 * Layout:
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  Branding + live project and system status, then any    │
 *   │  warning cards (providers, engram, memory sleep) in the │
 *   │  same grid, wrapping onto a second row                  │
 *   ├─────────────────────────────────────────────────────────┤
 *   │  One list: running now on top (agents, jobs, flows,     │
 *   │  scheduled tasks), then the last 24 hours' finished     │
 *   │  jobs, flows and scheduled tasks                        │
 *   └─────────────────────────────────────────────────────────┘
 *
 * Every row is one design (`RunTable.tsx`) over one progress model
 * (`run-rows.ts`). Width is the full viewport width with side padding. Any
 * fixed cap left a dead band on the right on wide monitors.
 */
function DashboardHomeBody({
  automations,
  scope,
}: {
  automations: AutomationsFeed;
  scope: AutomationsFeedScope;
}) {
  // Scheduled runs are not on the event stream, so the history refreshes when
  // the set of live automations changes (a run finishing leaves the set).
  const liveKey = useMemo(
    () => automations.cards.map((card) => card.id).sort().join("|"),
    [automations.cards],
  );

  return (
    <div className="w-full [container-type:inline-size] [container-name:dashboard-home]">
      <div className="w-full space-y-6 px-4 pb-8 [@container_dashboard-home_(min-width:36rem)]:px-[var(--page-gutter)]">
        <DashboardStatusRow feed={automations}>
          <DeadProviderAlert />
          <EngramCoordinatorAlert />
          <MemorySleepFaults />
        </DashboardStatusRow>
        <RunList feed={automations} scope={{ ...scope, refreshKey: liveKey }} />
      </div>
    </div>
  );
}

function DashboardHomeStandalone() {
  const { enabled: projectsEnabled, ready, allProjects, scopeProjectId } = useProject();
  const scope = {
    ready,
    projectId: scopeProjectId,
    allProjects: projectsEnabled && allProjects,
  };
  const automations = useAutomationsFeed("active", scope);
  return <DashboardHomeBody automations={automations} scope={scope} />;
}

export function DashboardHome() {
  const shared = useSharedDashboardData();
  if (shared) {
    return <DashboardHomeBody automations={shared.automations} scope={shared.scope} />;
  }
  return <DashboardHomeStandalone />;
}

export default DashboardHome;
