// /manage/flows           -- tabbed Flows page, Library tab (default)
// /manage/flows/library   -- Library tab (alias of the default landing)
// /manage/flows/runs      -- Runs tab (historical + live execution snapshots)
// /manage/flows/providers -- Providers tab (external event sources)
//
// Library tab leads because it answers "what flows exist + are firing?",
// which is the more common operator question. Runs is the secondary view
// for drilling into a specific execution.

import { useCallback, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { FlaskConical } from "lucide-react";
import PageShell from "@/components/PageShell";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import FlowRunsTable from "@/pages/flows/FlowRunsTable";
import FlowLibraryTable from "@/pages/flows/FlowLibraryTable";
import FlowProvidersTable from "@/pages/flows/FlowProvidersTable";
import FlowConfigsTable from "@/pages/flows/FlowConfigsTable";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

type Tab = "library" | "runs" | "providers" | "configs";

const TAB_LABELS: Record<Tab, string> = {
  library: "Library",
  runs: "Runs",
  providers: "Providers",
  configs: "Configs",
};
const TAB_ORDER: Tab[] = ["library", "runs", "providers", "configs"];

const FLOWS_ASSIST_DEF = defineAssist({
  id: "manage-flows",
  title: "Flows",
  coverage: {
    level: "info",
    notes:
      "This page monitors Flowdown runs and lists the flow library, providers, and configs; acting on " +
      "flows is done through the flow tools.",
  },
  summary:
    "The Flows page: Flowdown automations -- a Library tab (what flows exist and are firing), a Runs tab " +
    "(live + historical executions), and Providers/Configs tabs. Mostly a monitoring and library surface.",
  context:
    "To act on flows -- start one, inspect a run, manage triggers (list/pause/resume/fire) -- the " +
    "`flow-router` skill routes to the flow tools and the deeper flowdown skills. For the consumer " +
    "picture of what flows are and how they help, the `easy-flows` skill has it. This page is where " +
    "the operator watches runs and browses the library.",
  panel: {
    title: "Flows",
    placeholder: "Ask about your flows…",
  },
});

export default function FlowRuns() {
  useAssistDefinition(FLOWS_ASSIST_DEF, "page");
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  // Library is the default landing tab. /manage/flows/runs is the
  // explicit Runs view; /manage/flows or /manage/flows/library both
  // land on Library.
  const tab: Tab = pathname.endsWith("/runs")
    ? "runs"
    : pathname.endsWith("/providers")
      ? "providers"
      : pathname.endsWith("/configs")
        ? "configs"
        : "library";
  const [runTotal, setRunTotal] = useState(0);
  const [flowCount, setFlowCount] = useState(0);
  const [providerCount, setProviderCount] = useState(0);
  const [configCount, setConfigCount] = useState(0);

  usePageSubtitle(
    tab === "runs"
      ? `${runTotal} run${runTotal === 1 ? "" : "s"}`
      : tab === "providers"
        ? `${providerCount} provider${providerCount === 1 ? "" : "s"}`
        : tab === "configs"
          ? `${configCount} config${configCount === 1 ? "" : "s"}`
          : `${flowCount} flow${flowCount === 1 ? "" : "s"}`,
  );

  const setTab = useCallback((next: Tab) => {
    // Preserve any query string (deep-link flow/ws params used by
    // FlowLibraryTable to auto-expand a specific row).
    const suffix = next === "runs"
      ? "/runs"
      : next === "providers"
        ? "/providers"
        : next === "configs"
          ? "/configs"
          : "";
    navigate(`/manage/flows${suffix}${search}`, { replace: true });
  }, [navigate, search]);

  return (
    <PageShell maxWidth="full"
      fullBleedHeader
      stickyHeader={
        <div className="flex items-center gap-1.5 px-6 py-3 overflow-x-auto scrollbar-none">
          {TAB_ORDER.map((value) => {
            const isActive = tab === value;
            return (
              <button
                key={value}
                onClick={() => setTab(value)}
                className={`px-4 py-1.5 rounded-full text-sm font-semibold transition-colors whitespace-nowrap ${
                  isActive
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground hover:bg-muted"
                }`}
              >
                {TAB_LABELS[value]}
              </button>
            );
          })}
        </div>
      }
    >
      <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-[hsl(var(--status-info)/0.3)] bg-[hsl(var(--status-info)/0.1)] px-4 py-2.5">
        <FlaskConical className="mt-0.5 h-9 w-9 shrink-0 text-[hsl(var(--status-info))]" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">Early access</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Flows is still in active development. It works, but please don't depend on it
            for mission-critical work just yet.
          </p>
        </div>
      </div>
      {tab === "library" && <FlowLibraryTable onCountChange={setFlowCount} />}
      {tab === "runs" && <FlowRunsTable onTotalChange={setRunTotal} />}
      {tab === "providers" && <FlowProvidersTable onCountChange={setProviderCount} />}
      {tab === "configs" && <FlowConfigsTable onCountChange={setConfigCount} />}
    </PageShell>
  );
}
