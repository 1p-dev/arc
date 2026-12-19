import { useCallback, useEffect, useMemo, useState } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { useArcTarget, type ArcTargetState } from "@/components/apps/useArcTarget";
import {
  dashboardHrefForLiveArcTab,
  inboxHrefForOldLink,
  liveArcHrefForDashboardSearch,
} from "@/components/dashboard/dashboard-links";
import { PageView } from "@/components/pages/PageView";
import { buildDefaultDashboardPage } from "@/components/pages/page-types";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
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
    "The Dashboard is the operator's overview: live status cards, health warnings such as Memory sleep, " +
    "and one list of work with a progress bar on each row: what is running now at the top (agents at work, " +
    "jobs, flows and scheduled tasks), then the jobs, flows and scheduled tasks that finished in the last 24 hours.",
  context:
    "Each row's bar says how far along the work is from what its source reports: a job's tasks done over tasks " +
    "planned, a scheduled task's elapsed time against its previous run (striped when it runs longer than usual), " +
    "or a moving bar when there is no total, as for an agent at work or a flow's branching path. Amber means " +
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
 * Whether the selected project scope has an arc, so Organization, Tasks, and Decisions hide in no-arc projects just as
 * Live arc's `arcOnly` tabs do. Defaults to `true` while settling to avoid shifting tabs on arc-enabled installs.
 */
function useDashboardHasArc(target: ArcTargetState, enabled: boolean): boolean {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { ready, scopeProjectId, lastProjectId, allProjects } = useProject();
  const concreteProjectId = ready === false ? null : scopeProjectId || lastProjectId || null;
  const needsProjectCheck =
    enabled &&
    target.settled &&
    !target.failed &&
    !target.notSetUp &&
    !target.pretend &&
    allProjects !== true &&
    Boolean(target.chat) &&
    Boolean(concreteProjectId);

  const [projectArc, setProjectArc] = useState<{ projectId: string; hasArc: boolean } | null>(null);

  useEffect(() => {
    if (!needsProjectCheck || !concreteProjectId || !gateway || status !== "connected") return;
    let cancelled = false;
    void gateway
      .request("journal.query", { project: concreteProjectId, limit: 1, runtime: true })
      .then(
        (res) => {
          if (cancelled) return;
          const payload =
            res.ok && res.payload && typeof res.payload === "object"
              ? (res.payload as { entries?: unknown })
              : null;
          const hasArc = payload && Array.isArray(payload.entries) ? payload.entries.length > 0 : true;
          setProjectArc({ projectId: concreteProjectId, hasArc });
        },
        () => {
          if (!cancelled) setProjectArc({ projectId: concreteProjectId, hasArc: true });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [needsProjectCheck, concreteProjectId, gateway, status]);

  if (!target.settled) return true;
  if (target.failed || target.notSetUp || !target.chat) return false;
  if (allProjects === true) return !target.pretend && Boolean(target.chat);
  if (target.pretend) return Boolean(target.chat);
  if (projectArc && projectArc.projectId === concreteProjectId) return projectArc.hasArc;
  return true;
}

export default function DashboardPage() {
  useAssistDefinition(DASHBOARD_ASSIST_DEF, "page");
  const { itemId } = useParams<{ itemId?: string }>();
  const { search } = useLocation();
  const navigate = useNavigate();

  // Links that used to land here: Inbox links open /inbox, Live arc view links open /dashboard/<view>,
  // and chat-pinned Live arc links open Live arc's own page.
  const inbox = inboxHrefForOldLink(search);
  const dashboardTab = !itemId ? dashboardHrefForLiveArcTab(search) : null;
  const liveArc = !itemId && !dashboardTab ? liveArcHrefForDashboardSearch(search) : null;
  const redirecting = Boolean(inbox || dashboardTab || liveArc);

  const arcTarget = useArcTarget(!redirecting);
  const hasArc = useDashboardHasArc(arcTarget, !redirecting);
  const page = useMemo(() => buildDefaultDashboardPage(hasArc), [hasArc]);
  const firstId = page.items[0]?.id ?? "dashboard";
  const activeId = itemId && page.items.some((item) => item.id === itemId) ? itemId : firstId;

  const handleSelectItem = useCallback(
    (nextId: string) => {
      navigate(nextId === firstId ? "/dashboard" : `/dashboard/${nextId}`);
    },
    [firstId, navigate],
  );

  if (inbox) return <Navigate to={inbox} replace />;
  if (dashboardTab) return <Navigate to={dashboardTab} replace />;
  if (liveArc) return <Navigate to={liveArc} replace />;

  return (
    <PageView
      page={page}
      activeItemId={activeId}
      onSelectItem={handleSelectItem}
      underCorner
      arcTarget={arcTarget}
    />
  );
}
