// /manage/flows           -- the Flows page, Library tab (default): every flow,
//                            grouped by what needs the operator
// /manage/flows/library   -- the same tab (old links)
// /manage/flows/runs      -- every run, newest first, live ones on top
// /manage/flows/providers -- the external event sources flows listen to
// /manage/flows/configs   -- shared flow configuration
//
// A flow's own page is FlowDetail (/manage/flows/flow/<ws>/<name>) and a run's
// is FlowRunDetail (/manage/flows/<runId>). The old way to point at one flow,
// `/manage/flows/library?flow=<name>&ws=<id>`, redirects to the flow's page.

import { useCallback, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { FlaskConical, Workflow } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useProject } from "@/contexts/ProjectContext";
import FlowRunsTable from "@/pages/flows/FlowRunsTable";
import FlowLibraryTable from "@/pages/flows/FlowLibraryTable";
import FlowProvidersTable from "@/pages/flows/FlowProvidersTable";
import FlowConfigsTable from "@/pages/flows/FlowConfigsTable";
import { legacyFlowLink } from "@/pages/flows/flow-links";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

type Tab = "library" | "runs" | "providers" | "configs";

const TAB_LABELS: Record<Tab, string> = {
  library: "Library",
  runs: "Runs",
  providers: "Providers",
  configs: "Configs",
};
const TAB_ORDER: Tab[] = ["library", "runs", "providers", "configs"];

const FLOWS_LEAD =
  "A flow is a process written down in plain language, which your agents then run the same way "
  + "every time, with each run recorded so you can see what happened.";

const FLOWS_ASSIST_DEF = defineAssist({
  id: "manage-flows",
  title: "Flows",
  coverage: {
    level: "info",
    notes:
      "This page lists flows with their health and runs, and can run a flow, turn its triggers on or off and " +
      "cancel a run; building and changing flows is done in the flow's editing chat and through the flow tools.",
  },
  summary:
    "The Flows page. Library lists every flow grouped by what needs the operator: Needs attention (the last run " +
    "failed, a run is waiting for a reply, it can't be read, or a trigger has an error), Running now, Ready, Not " +
    "accepted yet (no accepted build, so nothing can start it), and Off (its triggers are all off). Each row says " +
    "what starts the flow and shows its " +
    "recent runs as a bar, one segment per run, and opens the flow's own page. Status and Trigger dropdowns filter " +
    "the list. Runs lists every run, live ones first; Providers and Configs are shared across projects. Library and " +
    "Runs follow the project chosen in the sidebar.",
  context:
    "A flow's own page (Overview, Runs, Definition, Projects) has its triggers with on/off switches and test fire, " +
    "its accepted build and acceptance tests, lint and requirements, and Run, Edit and Show in Files. Disable all " +
    "triggers is in the list's ... menu. To act on flows beyond that -- start one with inputs, inspect a run, manage " +
    "triggers -- the `flow-router` skill routes to the flow tools and the deeper flowdown skills. For what flows are " +
    "and how they help, the `player-one-flows` skill has it.",
  panel: {
    title: "Flows",
    placeholder: "Ask about your flows…",
  },
});

export default function FlowRuns() {
  useAssistDefinition(FLOWS_ASSIST_DEF, "page");
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const {
    enabled: projectsEnabled,
    selectedProject,
    allProjects,
    scopeProjectId: effectiveProjectId,
    ready,
  } = useProject();
  const scopeKey = ready ? (effectiveProjectId ?? "__all-projects__") : "__pending__";
  const tab: Tab = pathname.endsWith("/runs")
    ? "runs"
    : pathname.endsWith("/providers")
      ? "providers"
      : pathname.endsWith("/configs")
        ? "configs"
        : "library";
  const [runCountSnapshot, setRunCountSnapshot] = useState({ scopeKey, count: 0 });
  const [flowCountSnapshot, setFlowCountSnapshot] = useState({ scopeKey, count: 0 });
  const [providerCount, setProviderCount] = useState(0);
  const [configCount, setConfigCount] = useState(0);
  const projectScopedTab = tab === "library" || tab === "runs";
  const runTotal = runCountSnapshot.scopeKey === scopeKey ? runCountSnapshot.count : 0;
  const flowCount = flowCountSnapshot.scopeKey === scopeKey ? flowCountSnapshot.count : 0;
  const setRunTotal = useCallback((count: number) => {
    setRunCountSnapshot({ scopeKey, count });
  }, [scopeKey]);
  const setFlowCount = useCallback((count: number) => {
    setFlowCountSnapshot({ scopeKey, count });
  }, [scopeKey]);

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
    // Keep the query string: the filters live there, and the providers tab
    // reads its own deep-link params from it.
    const suffix = next === "library" ? "" : `/${next}`;
    navigate(`/manage/flows${suffix}${search}`, { replace: true });
  }, [navigate, search]);

  // The old way to point at one flow lands on the flow's own page.
  const legacyTarget = tab === "library" ? legacyFlowLink(new URLSearchParams(search)) : null;
  if (legacyTarget) return <Navigate to={legacyTarget} replace />;

  return (
    <PageShell
      fullBleedHeader
      pageHeader={
        <PageHeader
          icon={Workflow}
          title="Flows"
          titleAction={(
            <AssistExplainButton
              prompt="Explain what flows are in Player One: what a flow describes, how it differs from a job, and when I should build one."
              title="Help with flows"
            />
          )}
          description={tab === "providers"
            ? "Manage flow providers shared across all projects."
            : tab === "configs"
              ? "Manage flow configuration shared across all projects."
              : !ready
                ? "Loading project scope..."
                : !projectsEnabled
                  ? `${FLOWS_LEAD} Showing flows on this installation.`
                  : allProjects
                    ? `${FLOWS_LEAD} Showing flows across all projects.`
                    : `${FLOWS_LEAD} Showing flows in ${selectedProject?.name ?? "the selected project"}.`}
        />
      }
      stickyHeader={
        <ResponsiveTabHeader role="navigation" aria-label="Flow views">
          {TAB_ORDER.map((value) => (
            <ResponsiveTab key={value} active={tab === value} onClick={() => setTab(value)}>
              {TAB_LABELS[value]}
            </ResponsiveTab>
          ))}
        </ResponsiveTabHeader>
      }
    >
      <Notice tone="info" compact className="mb-4">
        <FlaskConical aria-hidden="true" />
        <NoticeTitle>Early access</NoticeTitle>
        <NoticeText>
          Flows is still in active development. It works, but please don't depend on it for mission-critical work just yet.
        </NoticeText>
      </Notice>
      {projectScopedTab && !ready && (
        <div role="status" className="py-16 text-center text-sm text-muted-foreground">
          Loading project scope...
        </div>
      )}
      {tab === "library" && ready && <FlowLibraryTable onCountChange={setFlowCount} />}
      {tab === "runs" && ready && <FlowRunsTable projectId={effectiveProjectId} onTotalChange={setRunTotal} />}
      {tab === "providers" && <FlowProvidersTable onCountChange={setProviderCount} />}
      {tab === "configs" && <FlowConfigsTable onCountChange={setConfigCount} />}
    </PageShell>
  );
}
