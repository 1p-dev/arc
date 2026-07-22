import type { CSSProperties } from "react";
import { DashboardHome } from "@/components/dashboard/DashboardHome";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Dashboard page — operator-overview entry from the sidebar nav.
 *
 * Bypasses PageShell so the dashboard can fill the full viewport
 * width. PageShell caps content at `max-w-5xl` (1024px), which left a
 * wide empty band on the right when the dashboard's own 1400px content
 * container had to live inside it. Here we manage our own scroll
 * surface and reuse the indigo radial gradient backdrop so the page
 * still matches the rest of the app's vibrant feel.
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
      <div className="pt-6 pb-10">
        <DashboardHome />
      </div>
    </div>
  );
}
