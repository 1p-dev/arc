import type { CSSProperties } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { DashboardHome } from "@/components/dashboard/DashboardHome";
import { inboxHrefForOldLink, liveArcHrefForDashboardSearch } from "@/components/dashboard/dashboard-links";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Dashboard page — operator-overview entry from the sidebar nav.
 *
 * Manages its own scroll surface rather than using PageShell, and wears the
 * pages' shared wash (`.page-backdrop` in index.css, the demo's cool and warm
 * washes). Horizontal padding and vertical rhythm deliberately
 * mirror PageShell's (`--page-gutter`, `py-10`): the dashboard sits beside the
 * same nav as every other page, so content that starts at a different left
 * edge reads as a bug rather than a different layout.
 *
 * (The original reason for the bypass -- PageShell capping content at
 * `max-w-5xl` -- no longer applies; the shell runs full width now.)
 */
const backdropStyle: CSSProperties = {
  scrollbarGutter: "stable",
};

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

export default function DashboardPage() {
  useAssistDefinition(DASHBOARD_ASSIST_DEF, "page");
  const { search } = useLocation();
  // Links that used to land here: an old Inbox link opens the Inbox page, and any other Live arc link Live arc's page.
  const inbox = inboxHrefForOldLink(search);
  if (inbox) return <Navigate to={inbox} replace />;
  const liveArc = liveArcHrefForDashboardSearch(search);
  if (liveArc) return <Navigate to={liveArc} replace />;
  return (
    <div className="page-backdrop h-full overflow-auto bg-background" style={backdropStyle}>
      {/* From md up the full corner floats over the top right (10px down, 32px tall), so the cards start one page
          gutter (56px) down, in a band of their own under it; on a phone the top row is its own row, so 40px. */}
      <div className="pt-10 pb-10 md:pt-14">
        <DashboardHome />
      </div>
    </div>
  );
}
