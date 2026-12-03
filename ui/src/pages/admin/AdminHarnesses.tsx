import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { AlertCircle, RefreshCw, SquareCode } from "lucide-react";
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
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { HarnessAccountsSection } from "./harnesses/HarnessAccountsSection";
import { HarnessLimitSection } from "./harnesses/HarnessLimitSection";
import { HarnessModelSection } from "./harnesses/HarnessModelSection";
import { HarnessReportingSection } from "./harnesses/HarnessReportingSection";
import { HarnessSessionsSection } from "./harnesses/HarnessSessionsSection";
import { HarnessesSkeleton } from "./harnesses/HarnessesSkeleton";
import { useDeadlineTick } from "./harnesses/use-deadline-tick";
import { harnessFromPath, harnessLabel, harnessPath, harnessTabs, isProfilesPath, nextDeadline, PROFILES_PATH } from "./harnesses/model";
import { RoutingProfilesSection } from "./harnesses/RoutingProfilesSection";

/**
 * Admin > AI Providers > Harnesses (`/admin/harnesses`): the coding harnesses Arc runs (Claude Code, Codex, Kimi Code,
 * OpenCode, and any other with a rule of its own), a tab each, at its own address. Each tab is that harness's own list of accounts (the
 * operator adds, takes out and orders them) and where each stands, what it does at a limit, its model, whether it
 * reports to its maker (and, for Claude Code, loads the claude.ai connectors), and its live sessions. It reads `harnesses.pool.get`, edits the list through `harnesses.pool.add`, `.remove` and `.order`, and
 * saves the harness's model and option at a limit on its built-in routing profile (its rule, scope `harness:<name>`)
 * through `routing.profiles.set`, the call the routing tool makes, and its reporting settings through
 * `harnesses.settings.set`. A last tab, Profiles (`/admin/harnesses/profiles`),
 * lists every routing profile and edits the custom ones. Accounts is where accounts are connected, renamed and turned off.
 */
const HARNESSES_ASSIST = defineAssist({
  id: "admin-harnesses",
  title: "Harnesses",
  coverage: {
    level: "full",
    notes:
      "The agent can explain the list and what cooling and waiting mean, and do what the page does: add, remove and reorder the harness's accounts with the harness_pools tool, change the option at a limit and the model with the routing tool, lift one account's cooldown with the providers tool, and turn Reporting and connectors on or off with the harness_pools tool, but only when the operator asks in their own message. The one thing it cannot do for the operator is say yes to an account that bills: it raises a card in the chat, and the operator's Allow there (or Add account on this page) is the yes. Connecting, renaming and turning accounts off are Accounts'.",
  },
  summary:
    "Admin > AI Providers > Harnesses: a tab for each coding harness Arc runs, such as Claude Code and Codex. A tab shows the harness's " +
    "Accounts (its own list, tried in order with a cooling account last; direct and router-derived accounts each showing their service logo, <Service> · via CLIProxyAPI, plan and email where known; each Ready, Cooling with the reason and when it returns, Turned off, Signed out, Off in router, Unavailable, Router offline, or Needs your OK; " +
    "with Clear cooldown, Add account, Remove in a row's menu, drag or the grip's menu to reorder, a Pay per use mark on an account that bills " +
    "and the operator's yes before one is added, Joined by itself on a plan account of the harness's own family, and Allow on one that needs the operator's OK), " +
    "At a limit (Switch account or Wait, kept in the harness's routing rule), its Model, " +
    "Reporting (whether the harness sends its maker usage and error reports, off by default for every harness, with what off also stops; " +
    "and for Claude Code, Load my claude.ai connectors, off by default too), and its Sessions " +
    "(what each is doing, the account it is on, and whether it waits for an account to come back). " +
    "A last tab, Profiles, lists every routing profile (a named list of models with its option at a limit that harness agents run on): " +
    "the built-in one of each harness, edited on that harness's tab, and the custom ones, made, edited and deleted there.",
  skills: ["ui-harnesses"],
  panel: { title: "Harnesses", placeholder: "Ask about harnesses…" },
  prompts: [
    {
      id: "why-waiting",
      label: "Why is a session waiting?",
      prompt: "A coding session is waiting for an account. Which accounts are cooling, when does the first one come back, and what are my options?",
    },
  ],
});

export default function AdminHarnesses() {
  useAssistDefinition(HARNESSES_ASSIST, "page");
  const { pathname } = useLocation();
  return isProfilesPath(pathname) ? <ProfilesTab /> : <HarnessTab harness={harnessFromPath(pathname)} />;
}

/** The tabs: a harness each (the ones the page always has, then those the routing table names), then Profiles. */
function HarnessesTabs({ open }: { open: string | null }) {
  const routingApi = useRoutingApi();
  const [inTable, setInTable] = useState<string[]>([]);
  useEffect(() => {
    void routingApi
      .getTable()
      .then((table) => setInTable(harnessesInTable(table)))
      .catch(() => {
        /* the standing tabs stay */
      });
  }, [routingApi]);
  const tabs = harnessTabs(inTable, open ?? undefined);
  return (
    <ResponsiveTabHeader>
      {tabs.map((tab) => (
        <ResponsiveTab key={tab} asChild active={tab === open}>
          <Link to={harnessPath(tab)} aria-current={tab === open ? "page" : undefined}>
            {harnessLabel(tab)}
          </Link>
        </ResponsiveTab>
      ))}
      <ResponsiveTab asChild active={open === null}>
        <Link to={PROFILES_PATH} aria-current={open === null ? "page" : undefined}>
          Profiles
        </Link>
      </ResponsiveTab>
    </ResponsiveTabHeader>
  );
}

function ProfilesTab() {
  return (
    <PageShell
      stickyHeader={<HarnessesTabs open={null} />}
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
          description="Named lists of models your harness agents run on, first model first, with what each does when an account reaches its limit."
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

  /**
   * The harness's model or option at a limit, saved on its built-in routing profile (its rule) by the one call the
   * routing tool makes, which changes that and nothing else of the rule.
   */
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

  const stickyHeader = <HarnessesTabs open={harness} />;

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
        <HarnessAccountsSection key={harness} view={view} now={now} reload={reload} />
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
          icon={SquareCode}
          title={name}
          titleAction={
            <AssistExplainButton
              prompt={`Explain the ${name} page: how Arc picks the account ${name} runs on, what a cooling account and a waiting session mean, and what switching account or waiting at a limit changes.`}
              title="Help with this page"
            />
          }
          description={`How Arc runs ${name} for your agents: the accounts it uses, what it does at a limit, its model, and its sessions.`}
        />
      )}
    >
      <div className="max-w-4xl space-y-10" data-admin-harnesses-page data-assist-surface={`Admin › Harnesses › ${name}`}>
        {body}
      </div>
    </PageShell>
  );
}
