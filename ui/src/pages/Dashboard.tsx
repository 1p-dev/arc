import { useCallback, useMemo, useState } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { ARC_LIVE_APP_NAME, useArcTarget, type ArcTargetState } from "@/components/apps/useArcTarget";
import { DashboardDataProvider } from "@/components/dashboard/board/DashboardDataProvider";
import {
  dashboardHrefForLiveArcTab,
  inboxHrefForOldLink,
  liveArcHrefForDashboardSearch,
  resolveDashboardItemId,
  runningHrefForDashboardSearch,
} from "@/components/dashboard/dashboard-links";
import { EditablePageView } from "@/components/pages/EditablePageView";
import {
  buildDefaultDashboardPage,
  DEFAULT_DASHBOARD_PAGE_ID,
  filterDashboardPageItems,
  liveArcSlotKeys,
} from "@/components/pages/page-types";
import { useAppPages } from "@/components/pages/useAppPages";
import { useProject } from "@/contexts/ProjectContext";
import type { AppAddress } from "@/lib/app-routes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Dashboard page — operator-overview entry from the sidebar nav, shown under
 * the site's tab row: Dashboard (`DashboardHome`), then Live arc's Activity,
 * Organization, Tasks, and Decisions (the last three hidden when the selected
 * project has no arc). The Dashboard keeps the full status corner at the top
 * right on desktop, so the tab row sits under the corner's band (`underCorner`).
 */

const DASHBOARD_ASSIST_DEF = defineAssist({
  id: "dashboard",
  title: "Dashboard",
  coverage: {
    level: "partial",
    notes:
      "An overview whose Memory sleep warning can start a guided repair and whose rows can stop a running agent or job; everything else opens its own page.",
  },
  summary:
    "The Dashboard opens on the Board tab (a live four-column Kanban board — Next, Working, Checking, Done today — " +
    "with a compact Needs attention strip, Active agents panel, and 7-day activity bars), followed by the Running tab " +
    "(live status cards, health warnings such as Memory sleep, and the running-and-recent work list) and Live arc's tabs.",
  context:
    "A row's bar says how far along the work is, from what its source reports: a job's tasks done over tasks " +
    "planned, or a scheduled task's elapsed time against its previous run (striped when it runs longer than that). " +
    "Running work with nothing to measure against, such as an agent at work or a flow, whose path can branch, " +
    "has no bar: a pulsing blue dot beside its status says it is busy, and a flow also says how many steps are " +
    "done. \"No message to show\" means Arc has no readable message from that chat to quote. Amber means " +
    "it is waiting on the operator; a hatched grey bar is queued for a free slot. In the history a failed or " +
    "stopped bar ends where the work stopped, and a schedule that ran several times is one row with a segment " +
    "per run. A row's stop button stops an agent's run or asks a job to stop (resumable); flows and scheduled " +
    "tasks are stopped from their own pages. When the operator wants to act on something here, use the tool " +
    "for that thing or send them to the right page (the `web-ui-pages` skill has the routes). The Memory sleep " +
    "warning can open this panel with the affected spaces and a request to use the `heal-engram` skill. The " +
    "Agents figure under Live work opens the Active agents page.",
  panel: {
    title: "Dashboard",
    placeholder: "Ask about anything on your dashboard…",
  },
});

/**
 * Fallback arc presence from `arc.target` before the shared Live arc frame has mounted and reported `"arc"` (0 or 1).
 * Stays `false` while settling so installs without an arc never flash Organization, Tasks, or Decisions.
 */
function targetHasArc(target: ArcTargetState, allProjects: boolean): boolean {
  if (!target.settled) return false;
  if (target.failed || target.notSetUp || !target.chat) return false;
  if (allProjects) return !target.pretend && Boolean(target.chat);
  return Boolean(target.chat);
}

function DashboardPageBody({ itemId, search }: { itemId?: string; search: string }) {
  const navigate = useNavigate();
  const { allProjects } = useProject();
  const arcTarget = useArcTarget();
  const { pages } = useAppPages();
  // Authoritative report from Live arc (`PlayerOne.setCount("arc", 1 | 0)`); null until the frame has reported.
  const [reportedHasArc, setReportedHasArc] = useState<boolean | null>(null);
  const settling = reportedHasArc === null && !arcTarget.settled;
  const hasArc = reportedHasArc ?? targetHasArc(arcTarget, allProjects === true);

  const storedPage = useMemo(
    () => pages.find((entry) => entry.id === DEFAULT_DASHBOARD_PAGE_ID) ?? buildDefaultDashboardPage(true),
    [pages],
  );
  const displayPage = useMemo(
    () => filterDashboardPageItems(storedPage, hasArc, settling ? itemId : null),
    [storedPage, hasArc, settling, itemId],
  );
  const eagerSlotKeys = useMemo(() => (hasArc ? liveArcSlotKeys(displayPage) : []), [displayPage, hasArc]);

  // Old links with ?status= or ?kind= land on whichever tab holds arc/dashboard (Running).
  const runningTarget = !itemId ? runningHrefForDashboardSearch(search, displayPage.items) : null;

  const firstId = displayPage.items[0]?.id ?? "dashboard";
  const activeId = resolveDashboardItemId(itemId, displayPage.items);

  const handleSelectItem = useCallback(
    (nextId: string) => {
      navigate(nextId === firstId ? "/dashboard" : `/dashboard/${nextId}`);
    },
    [firstId, navigate],
  );

  const handleAppCount = useCallback((appRef: AppAddress, view: string, n: number) => {
    if (appRef.source === "arc" && appRef.name === ARC_LIVE_APP_NAME && view === "arc") {
      setReportedHasArc(n > 0);
    }
  }, []);

  if (runningTarget) {
    return <Navigate to={runningTarget} replace />;
  }

  return (
    <DashboardDataProvider dashboardItems={displayPage.items}>
      <EditablePageView
        displayPage={displayPage}
        storedPage={storedPage}
        activeItemId={activeId}
        onSelectItem={handleSelectItem}
        underCorner
        arcTarget={arcTarget}
        eagerSlotKeys={eagerSlotKeys}
        onAppCount={handleAppCount}
      />
    </DashboardDataProvider>
  );
}

export default function DashboardPage() {
  useAssistDefinition(DASHBOARD_ASSIST_DEF, "page");
  const { itemId } = useParams<{ itemId?: string }>();
  const { search } = useLocation();

  // Links that used to land here: Inbox links open /inbox, Live arc view links open /dashboard/<view>,
  // and chat-pinned Live arc links open Live arc's own page, without querying arc.target first.
  const inbox = inboxHrefForOldLink(search);
  if (inbox) return <Navigate to={inbox} replace />;
  const dashboardTab = !itemId ? dashboardHrefForLiveArcTab(search) : null;
  if (dashboardTab) return <Navigate to={dashboardTab} replace />;
  const liveArc = !itemId ? liveArcHrefForDashboardSearch(search) : null;
  if (liveArc) return <Navigate to={liveArc} replace />;

  return <DashboardPageBody itemId={itemId} search={search} />;
}
