import { useMemo } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { LayoutGrid, Loader2 } from "lucide-react";

import { AppListRow } from "@/components/apps/AppListRow";
import { APPS_PAGE_ASSIST_DEF } from "@/components/apps/apps-assist";
import { projectIdsToRead, type AppListRow as Row } from "@/components/apps/apps-list-api";
import { useAppMenu, useAppRows, useAppsLiveRefresh } from "@/components/apps/useAppsList";
import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { AppsPagesTab } from "@/components/pages/AppsPagesTab";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { useProject } from "@/contexts/ProjectContext";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { cn } from "@/lib/utils";

const GET_AN_APP = "Ask your agent to make an app, or to copy one of Arc's and change it. It shows up here when it is ready.";

export default function Apps() {
  useAssistDefinition(APPS_PAGE_ASSIST_DEF, "page");
  const { ready } = useProject();
  const location = useLocation();
  const navigate = useNavigate();
  const isPagesTab = location.pathname === "/apps/pages" || location.pathname.startsWith("/apps/pages/");

  const tabHeader = (
    <ResponsiveTabHeader role="navigation" aria-label="Apps sections">
      <ResponsiveTab active={!isPagesTab} onClick={() => navigate("/apps")}>
        Apps
      </ResponsiveTab>
      <ResponsiveTab active={isPagesTab} onClick={() => navigate("/apps/pages")}>
        Pages
      </ResponsiveTab>
    </ResponsiveTabHeader>
  );

  if (isPagesTab) {
    return <AppsPagesTab stickyHeader={tabHeader} />;
  }

  if (!ready) {
    return (
      <PageShell fullBleedHeader stickyHeader={tabHeader}>
        <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
          Loading project scope...
        </div>
      </PageShell>
    );
  }
  return <ResolvedApps stickyHeader={tabHeader} />;
}

/**
 * Every Arc app as a row: Arc's own, then those of the project on screen (every project's in All projects), with
 * where each comes from, Open for the ones that open, and a switch that puts an app on the main menu. Nothing here
 * edits an app: an agent makes, copies and removes them (the `apps` tool).
 */
function ResolvedApps({ stickyHeader }: { stickyHeader: React.ReactNode }) {
  useAppsLiveRefresh();
  const { enabled, allProjects, scopeProjectId, projects } = useProject();
  const projectIds = useMemo(
    () => projectIdsToRead({ enabled, allProjects, scopeProjectId, projects }),
    [enabled, allProjects, scopeProjectId, projects],
  );
  const rows = useAppRows(projectIds);
  const menu = useAppMenu();
  const projectNames = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);

  const sourceLabel = (row: Row): string => {
    if (row.ref.source === "arc") return "Arc's own";
    const name = projectNames.get(row.ref.projectId) ?? (row.ref.projectId === DEFAULT_PROJECT_ID ? "Default Project" : "A project");
    return `Project: ${name}`;
  };

  const failed = rows.isError || menu.isError;
  const loading = !failed && (rows.isPending || !menu.ready);
  const apps = rows.data ?? [];
  const retry = () => {
    void rows.refetch();
    if (menu.isError) void menu.refetch();
  };

  return (
    <PageShell
      fullBleedHeader
      stickyHeader={stickyHeader}
      pageHeader={(
        <PageHeader
          icon={LayoutGrid}
          title={rows.isSuccess ? `Apps (${apps.length})` : "Apps"}
          description="Small web apps from Arc and your projects. Put one on the menu to open it from there."
          titleAction={(
            <AssistExplainButton
              prompt="Explain what Arc apps are: where they come from, what putting one on the menu does, and how I get a new one."
              title="Help with apps"
            />
          )}
        />
      )}
    >
      <div data-assist-surface="Apps">
        {loading ? (
          <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
            Loading apps...
          </div>
        ) : failed ? (
          <Notice tone="danger" accent>
            <NoticeText>Could not load your apps.</NoticeText>
            <NoticeEnd>
              <Button type="button" size="sm" variant="secondary" className="h-8 text-xs" onClick={retry}>
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : apps.length === 0 ? (
          <EmptyState icon={LayoutGrid} title="No apps yet" description={GET_AN_APP} />
        ) : (
          <>
            <ul aria-label="Apps" className={cn(SECTION_LIST_CLASS, "overflow-hidden")}>
              {apps.map((row) => (
                <AppListRow
                  key={row.key}
                  row={row}
                  sourceLabel={sourceLabel(row)}
                  onMenu={menu.isOn(row.key)}
                  menuLocked={menu.busy(row.key)}
                  onMenuChange={(on) => void menu.setOnMenu(row.key, row.ref, on)}
                />
              ))}
            </ul>
            <p className="mt-3 max-w-2xl text-xs text-muted-foreground">{GET_AN_APP}</p>
          </>
        )}
      </div>
    </PageShell>
  );
}
