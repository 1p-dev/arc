import type { CSSProperties } from "react";
import { DashboardHome } from "@/components/dashboard/DashboardHome";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Dashboard page — operator-overview entry from the sidebar nav.
 *
 * Manages its own scroll surface rather than using PageShell, and reuses the
 * same radial backdrop. Horizontal padding and vertical rhythm deliberately
 * mirror PageShell's (`--page-gutter`, `py-10`): the dashboard sits beside the
 * same nav as every other page, so content that starts at a different left
 * edge reads as a bug rather than a different layout.
 *
 * (The original reason for the bypass -- PageShell capping content at
 * `max-w-5xl` -- no longer applies; the shell runs full width now.)
 */
const backdropStyle: CSSProperties = {
  scrollbarGutter: "stable",
  backgroundImage:
    "radial-gradient(1200px 600px at 100% 0%, hsl(var(--brand-icon) / 0.08), transparent 60%), radial-gradient(900px 700px at 0% 100%, hsl(var(--brand-icon) / 0.05), transparent 55%)",
};

const DASHBOARD_ASSIST_DEF = defineAssist({
  id: "dashboard",
  title: "Dashboard",
  coverage: {
    level: "partial",
    notes:
      "A launchpad whose Memory sleep warning can start a guided repair; its other actions live on their own pages and tools.",
  },
  summary:
    "The Dashboard is the operator's overview and starting point for active jobs, recently used agents, " +
    "Memory Space health warnings and quick actions.",
  context:
    "This is primarily a launchpad. When the operator wants to act on something they see here, do it with the " +
    "tool for that thing or send them to the right page (the `web-ui-pages` skill has the routes). " +
    "The Memory sleep warning can open this panel with the affected spaces and a request to use the " +
    "`heal-engram` skill. The Agents figure under Live work opens the " +
    "Active agents page, where each genuinely running conversation can be watched or stopped.",
  panel: {
    title: "Dashboard",
    placeholder: "Ask about anything on your dashboard…",
  },
});

export default function DashboardPage() {
  useAssistDefinition(DASHBOARD_ASSIST_DEF, "page");
  return (
    <div className="h-full overflow-auto bg-background" style={backdropStyle}>
      <div className="pt-10 pb-10">
        <DashboardHome />
      </div>
    </div>
  );
}
