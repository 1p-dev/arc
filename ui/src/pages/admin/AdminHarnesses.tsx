import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { AlertCircle, ArrowLeft, Laptop, PlugZap, RefreshCw, SquareCode } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useCodersOverview, useHarnessesSummary, useMachinesOverview } from "@/gateway/harnessManager";
import {
  harnessesInTable,
  harnessSettingsFault,
  setHarnessSetting,
  useHarnessPool,
  type HarnessOnLimit,
  type HarnessSettingChoice,
} from "@/gateway/harnessPool";
import { useGateway } from "@/gateway/hooks";
import { useRoutingApi } from "@/gateway/routing";
import { saveRoutingProfile } from "@/gateway/routingProfiles";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { cn } from "@/lib/utils";
import Endpoints from "@/pages/Endpoints";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { CodersTab, countCoderWarnings, enrichCodersDataWithProjects } from "./harnesses/CodersTab";
import { HarnessLimitSection } from "./harnesses/HarnessLimitSection";
import { HarnessMachinesSection } from "./harnesses/HarnessMachinesSection";
import { HarnessModelSection } from "./harnesses/HarnessModelSection";
import { HarnessPoolBindingSection } from "./harnesses/HarnessPoolBindingSection";
import { HarnessReportingSection } from "./harnesses/HarnessReportingSection";
import { HarnessSessionsSection } from "./harnesses/HarnessSessionsSection";
import { HarnessSettingsUnavailableNotice } from "./harnesses/HarnessSettingsFaultNotice";
import { HarnessSettingsReset } from "./harnesses/HarnessSettingsReset";
import { countHarnessWarnings, HarnessesOverviewTab } from "./harnesses/HarnessesOverviewTab";
import { HarnessesSkeleton } from "./harnesses/HarnessesSkeleton";
import { TabWarningBadge } from "./harnesses/HarnessVisualParts";
import { countMachineWarnings } from "./harnesses/machines-model";
import { MachinesTab } from "./harnesses/MachinesTab";
import {
  CODERS_TAB_PATH,
  endpointHarnessTabs,
  ENDPOINTS_TAB_PATH,
  harnessLabel,
  harnessPath,
  harnessTransportMode,
  HARNESSES_TAB_PATH,
  MACHINE_HARNESSES,
  MACHINES_TAB_PATH,
  nextDeadline,
  resolveHarnessesRoute,
  type HarnessesTopTab,
} from "./harnesses/model";
import { useDeadlineTick } from "./harnesses/use-deadline-tick";

/**
 * Admin > AI Providers > Harnesses (`/admin/harnesses`):
 * - Tab 1: Coders (`/admin/harnesses`) — every coding agent grouped by project,
 *   its harness, a picker for the computer its new chats start on, what pays for it (pool + provenance or
 *   machine sign-in), optional seat readout, and live running chats.
 * - Tab 2: Machines (`/admin/harnesses?tab=machines`) — computers harnesses run on,
 *   optional seat limits (`Limit (optional): None` by default), and Antigravity
 *   sign-ins and quota.
 * - Tab 3: Harnesses (`/admin/harnesses?tab=harnesses`, deep-links at `/admin/harnesses/<name>`) —
 *   fallback defaults for endpoint-routed harnesses and one-line Antigravity link to
 *   Machines, with Configure → into each harness's full detail view (Pool & Accounts,
 *   At a limit, Model, Reporting, Sessions).
 * - Tab 4: LLM Endpoints (`/admin/harnesses?tab=endpoints`; `/admin/endpoints` redirects here).
 *   Shared routing profiles live at `/admin/routing/profiles` (`/admin/harnesses/profiles` redirects there).
 */
const HARNESSES_ASSIST = defineAssist({
  id: "admin-harnesses",
  title: "Harnesses",
  coverage: {
    level: "full",
    notes:
      "The agent can explain all four tabs (Coders, Machines, Harnesses, LLM Endpoints), both technical harness modes (endpoint-routed vs machine-signed-in), effective pool order (session -> project -> coder -> harness), paired machines, live sessions, and harness settings.",
  },
  summary:
    "Admin > AI Providers > Harnesses has four tabs: Coders (/admin/harnesses, every coding agent with its machine, " +
    "effective account pool or machine sign-in, optional project filter, live sessions nested under each agent with " +
    "where each runs, who pays and an expandable Why panel linking to the right editor, and computer seat counts), Machines " +
    "(/admin/harnesses?tab=machines, paired computers, optional seat limits, and Antigravity sign-ins), Harnesses " +
    "(/admin/harnesses?tab=harnesses, supported harness inventory with built-in Arc first, configured instances and " +
    "sign-ins by computer, Set up via direct sign-in or assisted setup, fallback pool links, and per-harness " +
    "deep-links at /admin/harnesses/<name> for Pool & Accounts, At a limit, Model, Reporting, and Sessions), and " +
    "LLM Endpoints (/admin/harnesses?tab=endpoints, direct OpenAI- and Anthropic-compatible HTTP endpoints).",
  skills: ["ui-harnesses"],
  panel: { title: "Harnesses", placeholder: "Ask about coders, machines, harnesses, or endpoints…" },
  prompts: [
    {
      id: "why-waiting",
      label: "Why is a session waiting?",
      prompt:
        "A coding session is waiting for an account. Which accounts are cooling, when does the first one come back, and what are my options?",
    },
  ],
});

const TAB_DESCRIPTIONS: Record<Exclude<HarnessesTopTab, "endpoints">, string> = {
  coders:
    "Every coding agent and its live sessions, where each runs, who pays, and why. Open any session to see why.",
  machines: "Computers harnesses run on, optional seat limits, and each machine's Antigravity sign-ins and quota.",
  harnesses: "Supported harnesses and where each is installed, with native Arc built in. Expand any harness to see instances by computer.",
};

type TabWarnings = {
  coders?: number;
  machines?: number;
  harnesses?: number;
};

function HarnessesTopTabs({
  activeTab,
  warnings,
  onRefresh,
}: {
  activeTab: HarnessesTopTab;
  warnings?: TabWarnings;
  onRefresh?: () => void;
}) {
  return (
    <ResponsiveTabHeader
      actions={
        onRefresh ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRefresh}
            className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh
          </Button>
        ) : undefined
      }
    >
      <ResponsiveTab asChild active={activeTab === "coders"}>
        <Link
          to={CODERS_TAB_PATH}
          aria-current={activeTab === "coders" ? "page" : undefined}
          data-harnesses-tab="coders"
        >
          <span>Coders</span>
          <TabWarningBadge count={warnings?.coders ?? 0} />
        </Link>
      </ResponsiveTab>
      <ResponsiveTab asChild active={activeTab === "machines"}>
        <Link
          to={MACHINES_TAB_PATH}
          aria-current={activeTab === "machines" ? "page" : undefined}
          data-harnesses-tab="machines"
        >
          <span>Machines</span>
          <TabWarningBadge count={warnings?.machines ?? 0} />
        </Link>
      </ResponsiveTab>
      <ResponsiveTab asChild active={activeTab === "harnesses"}>
        <Link
          to={HARNESSES_TAB_PATH}
          aria-current={activeTab === "harnesses" ? "page" : undefined}
          data-harnesses-tab="harnesses"
        >
          <span>Harnesses</span>
          <TabWarningBadge count={warnings?.harnesses ?? 0} />
        </Link>
      </ResponsiveTab>
      <ResponsiveTab asChild active={activeTab === "endpoints"}>
        <Link
          to={ENDPOINTS_TAB_PATH}
          aria-current={activeTab === "endpoints" ? "page" : undefined}
          data-harnesses-tab="endpoints"
        >
          LLM Endpoints
        </Link>
      </ResponsiveTab>
    </ResponsiveTabHeader>
  );
}

/**
 * Two-mode harness selector inside per-harness detail view (`/admin/harnesses/<name>`), flat on the page: the open
 * harness lifts one tier (ui-surfaces: a selection "moves an element up one tier; it does not draw a box").
 * - Endpoint-routed harnesses (use an Account Pool + Routing Profile)
 * - Machine-signed-in harnesses (Antigravity — run on paired Sidekick machines)
 */
function HarnessModeSelector({ open }: { open: string }) {
  const routingApi = useRoutingApi();
  const [inTable, setInTable] = useState<string[]>([]);
  useEffect(() => {
    void routingApi
      .getTable()
      .then((table) => setInTable(harnessesInTable(table)))
      .catch(() => {
        /* standing tabs stay */
      });
  }, [routingApi]);

  const endpointHarnesses = endpointHarnessTabs(inTable, open);

  return (
    <div
      className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-10"
      data-harness-mode-selector
    >
      <div className="min-w-0 space-y-1.5" data-harness-group="endpoint-routed">
        <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          <PlugZap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>Endpoint-routed</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {endpointHarnesses.map((id) => {
            const active = id === open;
            return (
              <Link
                key={id}
                to={harnessPath(id)}
                aria-current={active ? "page" : undefined}
                data-harness-chip={id}
                className={cn(
                  "inline-flex h-8 items-center rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11",
                  active
                    ? "bg-card font-semibold text-foreground shadow-raised"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {harnessLabel(id)}
              </Link>
            );
          })}
        </div>
      </div>

      <div className="shrink-0 space-y-1.5" data-harness-group="machine-signed-in">
        <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          <Laptop className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>Machine-signed-in</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {MACHINE_HARNESSES.map((id) => {
            const active = id === open;
            return (
              <Link
                key={id}
                to={harnessPath(id)}
                aria-current={active ? "page" : undefined}
                data-harness-chip={id}
                className={cn(
                  "inline-flex h-8 items-center rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11",
                  active
                    ? "bg-card font-semibold text-foreground shadow-raised"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {harnessLabel(id)}
              </Link>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default function AdminHarnesses() {
  useAssistDefinition(HARNESSES_ASSIST, "page");
  const { pathname, search } = useLocation();
  const route = resolveHarnessesRoute(pathname, search);

  if (route.tab === "endpoints") {
    return <Endpoints stickyHeader={<HarnessesTopTabs activeTab="endpoints" />} />;
  }
  if (route.tab === "coders") {
    return <CodersRouteView />;
  }
  if (route.tab === "machines") {
    return <MachinesRouteView />;
  }
  if (route.detailHarness) {
    return <HarnessDetailView harness={route.detailHarness} />;
  }
  return <HarnessesOverviewRouteView />;
}

function CodersRouteView() {
  const { data: rawData, loading, error, reload } = useCodersOverview();
  const projectCtx = useProjectOptional();
  const data = useMemo(
    () => (rawData ? enrichCodersDataWithProjects(rawData, projectCtx?.projects) : null),
    [rawData, projectCtx?.projects],
  );
  const coderWarnings = countCoderWarnings(data);

  return (
    <PageShell
      stickyHeader={
        <HarnessesTopTabs
          activeTab="coders"
          warnings={{ coders: coderWarnings }}
          onRefresh={() => void reload()}
        />
      }
      fullBleedHeader
      pageHeader={
        <PageHeader
          icon={SquareCode}
          title="Harnesses"
          titleAction={
            <AssistExplainButton
              prompt="Explain the Coders tab: which account pool or computer sign-in pays for each coder, and what changing the computer its new chats start on does to the chats it already has."
              title="Help with this page"
            />
          }
          description={TAB_DESCRIPTIONS.coders}
        />
      }
    >
      <div className="max-w-5xl pb-4" data-admin-harnesses-page>
        <CodersTab data={data} loading={loading} error={error} reload={reload} />
      </div>
    </PageShell>
  );
}

function MachinesRouteView() {
  const { data, loading, error, reload } = useMachinesOverview();
  const machineWarnings = countMachineWarnings(data);

  return (
    <PageShell
      stickyHeader={
        <HarnessesTopTabs
          activeTab="machines"
          warnings={{ machines: machineWarnings }}
          onRefresh={() => void reload({ forceProbe: true })}
        />
      }
      fullBleedHeader
      pageHeader={
        <PageHeader
          icon={Laptop}
          title="Harnesses"
          titleAction={
            <AssistExplainButton
              prompt="Explain the Machines tab: paired computers, optional seat limits, and computer sign-ins."
              title="Help with this page"
            />
          }
          description={TAB_DESCRIPTIONS.machines}
        />
      }
    >
      <div className="max-w-5xl pb-4" data-admin-harnesses-page>
        <MachinesTab data={data} loading={loading} error={error} reload={reload} />
      </div>
    </PageShell>
  );
}

function HarnessesOverviewRouteView() {
  const routingApi = useRoutingApi();
  const [inTable, setInTable] = useState<string[]>([]);
  useEffect(() => {
    void routingApi
      .getTable()
      .then((table) => setInTable(harnessesInTable(table)))
      .catch(() => {
        /* standing harnesses stay */
      });
  }, [routingApi]);

  const endpointIds = useMemo(() => endpointHarnessTabs(inTable), [inTable]);
  const allIds = useMemo(() => [...MACHINE_HARNESSES, ...endpointIds], [endpointIds]);
  const { views, failedIds, loading, error, now, reload } = useHarnessesSummary(allIds);
  const {
    data: machinesData,
    loading: machinesLoading,
    error: machinesError,
    reload: reloadMachines,
  } = useMachinesOverview();
  const harnessWarnings = countHarnessWarnings(views, now);

  const handleRefresh = () => {
    void reload();
    void reloadMachines({ forceProbe: true });
  };

  return (
    <PageShell
      stickyHeader={
        <HarnessesTopTabs
          activeTab="harnesses"
          warnings={{ harnesses: harnessWarnings }}
          onRefresh={handleRefresh}
        />
      }
      fullBleedHeader
      pageHeader={
        <PageHeader
          icon={SquareCode}
          title="Harnesses"
          titleAction={
            <AssistExplainButton
              prompt="Explain the Harnesses tab: built-in Arc, configured harness instances and sign-ins per computer, Set up, and fallback defaults."
              title="Help with this page"
            />
          }
          description={TAB_DESCRIPTIONS.harnesses}
        />
      }
    >
      <div className="max-w-5xl pb-4" data-admin-harnesses-page>
        <HarnessesOverviewTab
          endpointIds={endpointIds}
          views={views}
          failedIds={failedIds}
          loading={loading}
          error={error}
          now={now}
          reload={reload}
          machinesData={machinesData}
          machinesLoading={machinesLoading}
          machinesError={machinesError}
          reloadMachines={reloadMachines}
        />
      </div>
    </PageShell>
  );
}

function HarnessDetailView({ harness }: { harness: string }) {
  const name = harnessLabel(harness);
  const gw = useGateway();
  const { view, error, skewMs, reload } = useHarnessPool(harness);

  const now = Date.now() + skewMs;
  useDeadlineTick(view ? nextDeadline(view, now) : null, skewMs, () => void reload());
  const showSkeleton = useDelayedTrue(view === null && error === null, LOADER_DELAY_MS);
  const mode = harnessTransportMode(harness, view);
  const isMachineMode = mode === "machine-signed-in";
  const fault = harnessSettingsFault(view);

  const saveRule = useCallback(
    async (patch: { models?: string[]; onLimit?: HarnessOnLimit }, done: string) => {
      try {
        if (!view?.profile) throw new Error(`${name} has no routing profile of its own.`);
        await saveRoutingProfile(gw, { id: view.profile, ...patch });
        await reload();
        toast.success(done);
      } catch (failure) {
        toast.error(`Couldn't save ${name}'s rule: ${failure instanceof Error ? failure.message : String(failure)}`);
        throw failure;
      }
    },
    [gw, view?.profile, reload, name],
  );

  const saveOnLimit = (onLimit: HarnessOnLimit) =>
    saveRule(
      { onLimit },
      onLimit === "wait"
        ? `${name} will wait for an account to come back`
        : `${name} will switch to the next account`,
    );
  const saveModels = (models: string[]) => {
    if (models.length === 0) {
      toast.error(`${name} needs a model. Add one, or discard the change.`);
      return Promise.reject(new Error("empty chain"));
    }
    return saveRule({ models }, `${name}'s model saved`);
  };

  const saveSetting = async (setting: "reporting" | "connectors", value: HarnessSettingChoice | "default") => {
    const what = setting === "reporting" ? `Reporting to ${view?.settings?.maker ?? "its maker"}` : "Connectors";
    try {
      await setHarnessSetting(gw, harness, setting, value);
      await reload();
      toast.success(
        value === "default"
          ? `${what} for ${name} is back on its default, off`
          : `${what} for ${name} is ${value} from its next turn`,
      );
    } catch (failure) {
      toast.error(`Couldn't save ${name}'s setting: ${failure instanceof Error ? failure.message : String(failure)}`);
      throw failure;
    }
  };

  const stickyHeader = <HarnessesTopTabs activeTab="harnesses" onRefresh={() => void reload()} />;

  const staleNotice = error ? (
    <Notice role="status" tone="warning" accent>
      <AlertCircle aria-hidden="true" />
      <NoticeText>{error} What is shown is from the last answer.</NoticeText>
      <NoticeEnd>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={ADMIN_ACTION_BUTTON_CLASS}
          onClick={() => void reload()}
        >
          Try again
        </Button>
      </NoticeEnd>
    </Notice>
  ) : null;

  let body: ReactNode;
  if (view === null && error === null) {
    body = showSkeleton ? <HarnessesSkeleton /> : null;
  } else if (view === null) {
    body = (
      <div role="alert">
        <EmptyState
          size="lg"
          icon={AlertCircle}
          title={`${name} could not be loaded`}
          description={error ?? undefined}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => void reload()}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </Button>
          }
        />
      </div>
    );
  } else if (fault) {
    // The limit option and the model are left out too: they show the built-in profile, which may not be the one saved.
    body = (
      <>
        {staleNotice}
        {fault.state === "damaged" ? (
          <HarnessSettingsReset key={harness} view={view} resetKeeps={fault.resetKeeps} reload={reload} />
        ) : (
          <HarnessSettingsUnavailableNotice harness={harness} onRetry={() => void reload()} />
        )}
        {isMachineMode ? <HarnessMachinesSection key={`${harness}-machines`} view={view} reload={reload} /> : null}
        <HarnessSessionsSection view={view} now={now} />
      </>
    );
  } else if (isMachineMode) {
    body = (
      <>
        {staleNotice}
        <HarnessMachinesSection key={harness} view={view} reload={reload} />
        <HarnessReportingSection view={view} onChange={saveSetting} />
        <HarnessSessionsSection view={view} now={now} />
      </>
    );
  } else {
    body = (
      <>
        {staleNotice}
        <HarnessPoolBindingSection key={harness} view={view} now={now} reload={reload} />
        <HarnessLimitSection view={view} now={now} onChange={saveOnLimit} />
        <HarnessModelSection view={view} onSave={saveModels} />
        <HarnessReportingSection view={view} onChange={saveSetting} />
        <HarnessSessionsSection view={view} now={now} />
      </>
    );
  }

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={
        <PageHeader
          icon={isMachineMode ? Laptop : SquareCode}
          title={name}
          titleAction={
            <AssistExplainButton
              prompt={`Explain the ${name} page: how Arc runs ${name}, its transport mode, and what its sessions show.`}
              title="Help with this page"
            />
          }
          description={
            isMachineMode
              ? `Machine-signed-in harness: runs on paired Sidekick computers using each machine's own sign-in.`
              : `Endpoint-routed harness: consumes an Account Pool and Routing Profile through Arc's endpoint.`
          }
        />
      }
    >
      <div
        className="max-w-4xl space-y-6"
        data-admin-harnesses-page
        data-harness-mode={mode}
        data-assist-surface={`Admin › Harnesses › ${name}`}
      >
        <div>
          <Link
            to={HARNESSES_TAB_PATH}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [@media(pointer:coarse)]:min-h-11"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            All harnesses
          </Link>
        </div>
        <HarnessModeSelector open={harness} />
        {body}
      </div>
    </PageShell>
  );
}
