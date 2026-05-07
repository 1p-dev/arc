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
import PageShell from "@/components/PageShell";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import FlowRunsTable from "@/pages/flows/FlowRunsTable";
import FlowLibraryTable from "@/pages/flows/FlowLibraryTable";
import FlowProvidersTable from "@/pages/flows/FlowProvidersTable";
import FlowConfigsTable from "@/pages/flows/FlowConfigsTable";

type Tab = "library" | "runs" | "providers" | "configs";

const TAB_LABELS: Record<Tab, string> = {
  library: "Library",
  runs: "Runs",
  providers: "Providers",
  configs: "Configs",
};
const TAB_ORDER: Tab[] = ["library", "runs", "providers", "configs"];

export default function FlowRuns() {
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
    <PageShell
      fullBleedHeader
      stickyHeader={
        <div className="flex items-center border-b border-border bg-card px-4 overflow-x-auto scrollbar-none">
          {TAB_ORDER.map((value) => {
            const isActive = tab === value;
            return (
              <button
                key={value}
                onClick={() => setTab(value)}
                className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  isActive
                    ? "border-primary text-primary"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                {TAB_LABELS[value]}
              </button>
            );
          })}
        </div>
      }
    >
      {tab === "library" && <FlowLibraryTable onCountChange={setFlowCount} />}
      {tab === "runs" && <FlowRunsTable onTotalChange={setRunTotal} />}
      {tab === "providers" && <FlowProvidersTable onCountChange={setProviderCount} />}
      {tab === "configs" && <FlowConfigsTable onCountChange={setConfigCount} />}
    </PageShell>
  );
}
