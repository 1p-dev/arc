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
  useHarnessPool,
  withHarnessRule,
  type HarnessOnLimit,
  type HarnessRulePatch,
} from "@/gateway/harnessPool";
import { RoutingSetError, useRoutingApi } from "@/gateway/routing";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { HarnessAccountsSection } from "./harnesses/HarnessAccountsSection";
import { HarnessLimitSection } from "./harnesses/HarnessLimitSection";
import { HarnessModelSection } from "./harnesses/HarnessModelSection";
import { HarnessSessionsSection } from "./harnesses/HarnessSessionsSection";
import { HarnessesSkeleton } from "./harnesses/HarnessesSkeleton";
import { useDeadlineTick } from "./harnesses/use-deadline-tick";
import { harnessFromPath, harnessLabel, harnessPath, harnessTabs, nextDeadline } from "./harnesses/model";

/**
 * Admin > AI Providers > Harnesses (`/admin/harnesses`): the coding harnesses Arc runs (Claude Code, Codex, Kimi Code,
 * OpenCode and Pi, and any other with a rule of its own), a tab each, at its own address. Each tab is that harness's own list of accounts (the
 * operator adds, takes out and orders them) and where each stands, what it does at a limit, its model, and its live
 * sessions. It reads `harnesses.pool.get`, edits the list through `harnesses.pool.add`, `.remove` and `.order`, and
 * writes the harness's routing rule (scope `harness:<name>`) through the routing write, as Advanced Routing does.
 * Accounts is where accounts are connected, renamed and turned off.
 */
const HARNESSES_ASSIST = defineAssist({
  id: "admin-harnesses",
  title: "Harnesses",
  coverage: {
    level: "full",
    notes:
      "The agent can explain the list and what cooling and waiting mean, and do what the page does: add, remove and reorder the harness's accounts with the harness_pools tool, change the option at a limit and the model with the routing tool, and lift one account's cooldown with the providers tool. The one thing it cannot do for the operator is say yes to an account that bills: it raises a card in the chat, and the operator's Allow there (or Add account on this page) is the yes. Connecting, renaming and turning accounts off are Accounts'.",
  },
  summary:
    "Admin > AI Providers > Harnesses: a tab for each coding harness Arc runs, such as Claude Code and Codex. A tab shows the harness's " +
    "Accounts (its own list, tried in order with a cooling account last; each Ready or Cooling with the reason and when it returns, " +
    "with Clear cooldown, Add account, Remove in a row's menu, drag or the grip's menu to reorder, a Pay per use mark on an account that bills " +
    "and the operator's yes before one is added, Joined by itself on a plan account of the harness's own family, and Allow on one that needs the operator's OK), " +
    "At a limit (Switch account or Wait, kept in the harness's routing rule), its Model, and its Sessions " +
    "(what each is doing, the account it is on, and whether it waits for an account to come back).",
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
  const harness = harnessFromPath(pathname);
  const name = harnessLabel(harness);
  const routingApi = useRoutingApi();
  const { view, error, skewMs, reload } = useHarnessPool(harness);
  const [inTable, setInTable] = useState<string[]>([]);

  // The harnesses the routing table has rules for become tabs beside Claude Code and Codex.
  const readTable = useCallback(async () => {
    try {
      setInTable(harnessesInTable(await routingApi.getTable()));
    } catch {
      /* the two standing tabs stay */
    }
  }, [routingApi]);
  useEffect(() => {
    void readTable();
  }, [readTable]);

  const now = Date.now() + skewMs;
  useDeadlineTick(view ? nextDeadline(view, now) : null, skewMs, () => void reload());
  const showSkeleton = useDelayedTrue(view === null && error === null, LOADER_DELAY_MS);

  /** Read-modify-write the routing table: the harness's rule, changed as the page says and nothing else. */
  const saveRule = useCallback(
    async (patch: HarnessRulePatch, done: string) => {
      try {
        const table = await routingApi.getTable();
        await routingApi.setTable(withHarnessRule(table, harness, view?.rule?.id, patch));
        await Promise.all([reload(), readTable()]);
        toast.success(done);
      } catch (failure) {
        const detail =
          failure instanceof RoutingSetError && failure.diagnostics[0]?.message
            ? failure.diagnostics[0].message
            : failure instanceof Error
              ? failure.message
              : String(failure);
        toast.error(`Couldn't save ${name}'s rule: ${detail}`);
        throw failure;
      }
    },
    [routingApi, harness, view?.rule?.id, reload, readTable, name],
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

  const tabs = harnessTabs(inTable, harness);
  const stickyHeader = (
    <ResponsiveTabHeader>
      {tabs.map((tab) => (
        <ResponsiveTab key={tab} asChild active={tab === harness}>
          <Link to={harnessPath(tab)} aria-current={tab === harness ? "page" : undefined}>
            {harnessLabel(tab)}
          </Link>
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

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
