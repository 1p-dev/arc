import { LayoutDashboard } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { overviewSections } from "@/components/nav/admin-sections";
import { useAdminNavTree } from "@/components/nav/use-admin-nav-tree";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { AdminMenuSearch } from "./hub/AdminMenuSearch";
import { OverviewStrip } from "./overview/OverviewStrip";
import { SectionPanel } from "./overview/SectionPanel";

const OVERVIEW_ASSIST = defineAssist({
  id: "admin-overview",
  title: "Admin",
  coverage: {
    level: "info",
    notes: "A directory page. The pages it links to carry their own coverage.",
  },
  summary:
    "Admin > Overview: the landing page of the Admin menu. At the top a search field (\"Search Admin…\", Ctrl K) " +
    "that finds any Admin page in any section by its name, section or what it is for, the results replacing the " +
    "panels while a query is typed. Then a strip with the installation's name, whether the " +
    "runtime is connected and the runtime's version; then every Admin section as a panel, AI Providers first, then " +
    "Installation, Communications, Security and Memory (the menu keeps its own order): its name (a link to the " +
    "section's own page), a line on what it holds, its most-used pages as tiles, some with a live state such as " +
    "requests waiting or an account that needs signing in, and the rest of its pages under \"More in <section>\".",
  skills: ["ui-admin"],
  panel: {
    autoOpen: true,
    intro: "Player One can help you with admin, just ask here.",
    placeholder: "Ask about admin...",
    title: "Admin",
  },
});

/**
 * The Admin landing page (operator, 2026-11-15, option C). Still a directory,
 * not a dashboard: the Admin search on top (`hub/AdminMenuSearch.tsx`), shared
 * with the hub pages; then the strip names the installation, says whether the runtime
 * is up and gives its version, as the Overview always has; then each section
 * of the Admin tree, in the Overview's own order (AI Providers, Installation,
 * Communications, then the rest; `overviewSections`), is a panel with its most-used pages as tiles and the rest
 * as a short list, every panel's title linking to the section's hub page. The
 * sections, their summaries and their tiles all come from the Admin tree.
 */
export default function AdminOverview() {
  useAssistDefinition(OVERVIEW_ASSIST, "page");
  const sections = overviewSections(useAdminNavTree());
  return (
    <PageShell
      pageHeader={
        <PageHeader
          icon={LayoutDashboard}
          title="Admin"
          description="Everything you configure or supervise about this installation."
        />
      }
    >
      <div
        className="flex max-w-[58rem] flex-col gap-6"
        data-admin-overview
        data-assist-surface="Admin › Overview"
      >
        <AdminMenuSearch>
          <OverviewStrip />
          {sections.map((section) => <SectionPanel key={section.key} section={section} />)}
        </AdminMenuSearch>
      </div>
    </PageShell>
  );
}
