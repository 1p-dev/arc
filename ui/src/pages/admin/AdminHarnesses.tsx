import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { AlertCircle, Laptop, PlugZap, RefreshCw, SquareCode } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import {
  harnessesInTable,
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
import { HarnessLimitSection } from "./harnesses/HarnessLimitSection";
import { HarnessMachinesSection } from "./harnesses/HarnessMachinesSection";
import { HarnessModelSection } from "./harnesses/HarnessModelSection";
import { HarnessPoolBindingSection } from "./harnesses/HarnessPoolBindingSection";
import { HarnessReportingSection } from "./harnesses/HarnessReportingSection";
import { HarnessSessionsSection } from "./harnesses/HarnessSessionsSection";
import { HarnessesSkeleton } from "./harnesses/HarnessesSkeleton";
import {
  endpointHarnessTabs,
  ENDPOINTS_TAB_PATH,
  harnessFromPath,
  harnessLabel,
  harnessPath,
  harnessTransportMode,
  HARNESSES_ROUTE,
  isEndpointsTab,
  isProfilesPath,
  MACHINE_HARNESSES,
  nextDeadline,
  PROFILES_PATH,
} from "./harnesses/model";
import { RoutingProfilesSection } from "./harnesses/RoutingProfilesSection";
import { useDeadlineTick } from "./harnesses/use-deadline-tick";

/**
 * Admin > AI Providers > Harnesses (`/admin/harnesses`):
 * - Tab 1: Harnesses, split cleanly by technical transport mode:
 *   - Endpoint-routed (Claude Code, Codex, Kimi Code, OpenCode, Gemini CLI, GitHub Copilot):
 *     binds to an Account Pool + Routing Profile with a read-only preview of ready accounts.
 *   - Machine-signed-in (Antigravity): lists paired Sidekick machines, sign-in & quota state,
 *     active vs stale sessions, and default machine selection.
 *   Preserves `/admin/harnesses/:harness` deep-links.
 * - Tab 2: LLM Endpoints (`/admin/harnesses?tab=endpoints`; `/admin/endpoints` redirects here).
 * - Profiles (`/admin/harnesses/profiles`): shared routing profiles until Phase 5 moves it into `/admin/routing`.
 */
const HARNESSES_ASSIST = defineAssist({
  id: "admin-harnesses",
  title: "Harnesses",
  coverage: {
    level: "full",
    notes:
      "The agent can explain both technical harness modes (endpoint-routed vs machine-signed-in), inspect assigned pools, routing profiles, paired machines, and live sessions, and update harness settings when asked.",
  },
  summary:
    "Admin > AI Providers > Harnesses has tabs for Harnesses, Profiles, and LLM Endpoints. Harnesses splits coding " +
    "harnesses by technical mode: Endpoint-routed harnesses (Claude Code, Codex, Kimi Code, OpenCode, Gemini CLI, " +
    "GitHub Copilot) pick a shared Account Pool and a Routing Profile with a read-only preview of ready accounts, " +
    "At a limit behavior, Model, Reporting, and Sessions; Machine-signed-in harnesses (Antigravity) show paired " +
    "Sidekick machines, online and sign-in status, quota state, active vs stale sessions, and the default machine " +
    "for new sessions. LLM Endpoints lists the OpenAI- and Anthropic-compatible direct HTTP endpoints.",
  skills: ["ui-harnesses"],
  panel: { title: "Harnesses", placeholder: "Ask about harnesses or endpoints…" },
  prompts: [
    {
      id: "why-waiting",
      label: "Why is a session waiting?",
      prompt: "A coding session is waiting for an account. Which accounts are cooling, when does the first one come back, and what are my options?",
    },
  ],
});

type TopTab = "harnesses" | "profiles" | "endpoints";

function HarnessesTopTabs({ activeTab }: { activeTab: TopTab }) {
  return (
    <ResponsiveTabHeader>
      <ResponsiveTab asChild active={activeTab === "harnesses"}>
        <Link to={HARNESSES_ROUTE} aria-current={activeTab === "harnesses" ? "page" : undefined} data-harnesses-tab="harnesses">
          Harnesses
        </Link>
      </ResponsiveTab>
      <ResponsiveTab asChild active={activeTab === "profiles"}>
        <Link to={PROFILES_PATH} aria-current={activeTab === "profiles" ? "page" : undefined} data-harnesses-tab="profiles">
          Profiles
        </Link>
      </ResponsiveTab>
      <ResponsiveTab asChild active={activeTab === "endpoints"}>
        <Link to={ENDPOINTS_TAB_PATH} aria-current={activeTab === "endpoints" ? "page" : undefined} data-harnesses-tab="endpoints">
          LLM Endpoints
        </Link>
      </ResponsiveTab>
    </ResponsiveTabHeader>
  );
}

/**
 * Two-mode harness selector bar inside Tab 1:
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
      className="flex flex-col gap-3 rounded-2xl bg-card p-3.5 shadow-surface sm:flex-row sm:items-start sm:justify-between sm:gap-6"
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
                  "inline-flex h-8 items-center rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10",
                  active
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {harnessLabel(id)}
              </Link>
            );
          })}
        </div>
      </div>

      <div className="shrink-0 space-y-1.5 sm:border-l sm:border-border/60 sm:pl-5" data-harness-group="machine-signed-in">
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
                  "inline-flex h-8 items-center rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10",
                  active
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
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
  if (isEndpointsTab(search)) {
    return <Endpoints stickyHeader={<HarnessesTopTabs activeTab="endpoints" />} />;
  }
  if (isProfilesPath(pathname)) {
    return <ProfilesTab />;
  }
  return <HarnessTab harness={harnessFromPath(pathname)} />;
}

function ProfilesTab() {
  return (
    <PageShell
      stickyHeader={<HarnessesTopTabs activeTab="profiles" />}
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={SquareCode}
          title="Routing profiles"
          titleAction={
            <AssistExplainButton
              prompt="Explain routing profiles: what a profile is, how a harness agent uses one, which accounts it reaches, and what happens at a limit."
              title="Help with this page"
            />
          }
          description="Named lists of models your pools and harness agents run on, first model first, with what each does when an account reaches its limit."
        />
      )}
    >
      <div className="max-w-4xl space-y-10" data-admin-harnesses-page data-assist-surface="Admin › Harnesses › Profiles">
        <RoutingProfilesSection />
      </div>
    </PageShell>
  );
}

function HarnessTab({ harness }: { harness: string }) {
  const name = harnessLabel(harness);
  const gw = useGateway();
  const { view, error, skewMs, reload } = useHarnessPool(harness);

  const now = Date.now() + skewMs;
  useDeadlineTick(view ? nextDeadline(view, now) : null, skewMs, () => void reload());
  const showSkeleton = useDelayedTrue(view === null && error === null, LOADER_DELAY_MS);
  const mode = harnessTransportMode(harness, view);
  const isMachineMode = mode === "machine-signed-in";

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
      onLimit === "wait" ? `${name} will wait for an account to come back` : `${name} will switch to the next account`,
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
        value === "default" ? `${what} for ${name} is back on its default, off` : `${what} for ${name} is ${value} from its next turn`,
      );
    } catch (failure) {
      toast.error(`Couldn't save ${name}'s setting: ${failure instanceof Error ? failure.message : String(failure)}`);
      throw failure;
    }
  };

  const stickyHeader = <HarnessesTopTabs activeTab="harnesses" />;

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
            <Button type="button" size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS} onClick={() => void reload()}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </Button>
          }
        />
      </div>
    );
  } else if (isMachineMode) {
    body = (
      <>
        {error ? (
          <Notice role="status" tone="warning" accent>
            <AlertCircle aria-hidden="true" />
            <NoticeText>{error} What is shown is from the last answer.</NoticeText>
            <NoticeEnd>
              <Button type="button" size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS} onClick={() => void reload()}>
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : null}
        <HarnessMachinesSection key={harness} view={view} reload={reload} />
        <HarnessSessionsSection view={view} now={now} />
      </>
    );
  } else {
    body = (
      <>
        {error ? (
          <Notice role="status" tone="warning" accent>
            <AlertCircle aria-hidden="true" />
            <NoticeText>{error} What is shown is from the last answer.</NoticeText>
            <NoticeEnd>
              <Button type="button" size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS} onClick={() => void reload()}>
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : null}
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
      pageHeader={(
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
      )}
    >
      <div className="max-w-4xl space-y-8" data-admin-harnesses-page data-harness-mode={mode} data-assist-surface={`Admin › Harnesses › ${name}`}>
        <HarnessModeSelector open={harness} />
        {body}
      </div>
    </PageShell>
  );
}
