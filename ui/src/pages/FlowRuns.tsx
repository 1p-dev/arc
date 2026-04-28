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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import PageShell from "@/components/PageShell";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import FlowRunsTable from "@/pages/flows/FlowRunsTable";
import FlowLibraryTable from "@/pages/flows/FlowLibraryTable";
import FlowProvidersTable from "@/pages/flows/FlowProvidersTable";

type Tab = "library" | "runs" | "providers";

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
      : "library";
  const [runTotal, setRunTotal] = useState(0);
  const [flowCount, setFlowCount] = useState(0);
  const [providerCount, setProviderCount] = useState(0);

  usePageSubtitle(
    tab === "runs"
      ? `${runTotal} run${runTotal === 1 ? "" : "s"}`
      : tab === "providers"
        ? `${providerCount} provider${providerCount === 1 ? "" : "s"}`
        : `${flowCount} flow${flowCount === 1 ? "" : "s"}`,
  );

  const setTab = useCallback((next: Tab) => {
    // Preserve any query string (deep-link flow/ws params used by
    // FlowLibraryTable to auto-expand a specific row).
    const suffix = next === "runs" ? "/runs" : next === "providers" ? "/providers" : "";
    navigate(`/manage/flows${suffix}${search}`, { replace: true });
  }, [navigate, search]);

  return (
    <PageShell
      stickyHeader={
        <div className="py-4 flex items-center gap-3">
          <h1 className="text-xl font-semibold">Flows</h1>
          <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
            <TabsList>
              <TabsTrigger value="library">Library</TabsTrigger>
              <TabsTrigger value="runs">Runs</TabsTrigger>
              <TabsTrigger value="providers">Providers</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      }
    >
      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsContent value="library" className="mt-0">
          <FlowLibraryTable onCountChange={setFlowCount} />
        </TabsContent>
        <TabsContent value="runs" className="mt-0">
          <FlowRunsTable onTotalChange={setRunTotal} />
        </TabsContent>
        <TabsContent value="providers" className="mt-0">
          <FlowProvidersTable onCountChange={setProviderCount} />
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
