// /manage/flows          -- tabbed Flows page, Runs tab (default)
// /manage/flows/library   -- Library tab (flow definitions + triggers)
//
// Runs tab: historical + live execution snapshots (feeds from
// `flowdown.listRuns`).
// Library tab: every flow the runtime knows about across every
// workspace, with inline trigger subscriptions and the operator
// controls to enable/disable/test-fire them.

import { useCallback, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import PageShell from "@/components/PageShell";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import FlowRunsTable from "@/pages/flows/FlowRunsTable";
import FlowLibraryTable from "@/pages/flows/FlowLibraryTable";

type Tab = "runs" | "library";

export default function FlowRuns() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const tab: Tab = pathname.endsWith("/library") ? "library" : "runs";
  const [runTotal, setRunTotal] = useState(0);
  const [flowCount, setFlowCount] = useState(0);

  usePageSubtitle(
    tab === "runs"
      ? `${runTotal} run${runTotal === 1 ? "" : "s"}`
      : `${flowCount} flow${flowCount === 1 ? "" : "s"}`,
  );

  const setTab = useCallback((next: Tab) => {
    // Preserve any query string (deep-link flow/ws params used by
    // FlowLibraryTable to auto-expand a specific row).
    const suffix = next === "library" ? "/library" : "";
    navigate(`/manage/flows${suffix}${search}`, { replace: true });
  }, [navigate, search]);

  return (
    <PageShell
      stickyHeader={
        <div className="py-4 flex items-center gap-3">
          <h1 className="text-xl font-semibold">Flows</h1>
          <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
            <TabsList>
              <TabsTrigger value="runs">Runs</TabsTrigger>
              <TabsTrigger value="library">Library</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      }
    >
      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsContent value="runs" className="mt-0">
          <FlowRunsTable onTotalChange={setRunTotal} />
        </TabsContent>
        <TabsContent value="library" className="mt-0">
          <FlowLibraryTable onCountChange={setFlowCount} />
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
