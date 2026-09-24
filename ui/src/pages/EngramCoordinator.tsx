import { Link, useLocation } from "react-router-dom";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";

import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { MoonStar } from "lucide-react";
import { EngramHistory } from "@/components/engram/EngramHistory";
import { EngramOverview } from "@/components/engram/EngramOverview";
import { EngramSettings } from "@/components/engram/EngramSettings";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { EasyLoader } from "@/components/EasyLoader";
import { Button } from "@/components/ui/button";
import { useEngramCoordinator } from "@/hooks/useEngramCoordinator";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";
import { engramTabForPath, type EngramTab } from "@/lib/engram-route";

const TAB_ORDER: EngramTab[] = ["overview", "history", "settings"];
const TAB_LABELS: Record<EngramTab, string> = {
  overview: "Overview",
  history: "History",
  settings: "Settings",
};

const TAB_PROMPTS: Record<EngramTab, string> = {
  overview: "Explain what sleep does to a Memory Space, when it decides to run, and what it means if something is queued for a while.",
  history: "Explain this run history: what a failed sleep run means for what my agents remember, and what I should do about one.",
  settings: "Explain these sleep settings: how often sleep should run, and what the health checks and recovery do when a run goes wrong.",
};

const TAB_DESCRIPTIONS: Record<EngramTab, string> = {
  overview: "What the memory sleep coordinator is doing now: what is queued, what is running, and whether it is healthy.",
  history: "Past sleep runs and how each one ended, so a failure can be traced to the run that caused it.",
  settings: "When sleep runs, how often it checks itself, and what it does when a run does not recover.",
};

const ENGRAM_ASSIST_DEFINITIONS = [
  defineAssist({
    id: "manage-engram-overview",
    title: "Engram overview",
    coverage: {
      level: "partial",
      notes: "The assistant can queue a Memory Space sleep run; queue cancellation and overriding a low-capacity pause remain operator controls on this page.",
    },
    summary: "The Engram overview shows the global sleep coordinator, its safety state, active and queued work, and every Memory Space it can process.",
    skills: ["ui-engram"],
    panel: {
      autoOpen: true, title: "Engram", placeholder: "Ask about memory sleep…" },
    prompts: [
      { id: "explain-status", label: "Explain this status", prompt: "Explain Engram's current status and what, if anything, needs attention." },
    ],
  }),
  defineAssist({
    id: "manage-engram-history",
    title: "Engram history",
    coverage: {
      level: "info",
      notes: "Run history is read-only and visible on this page; the assistant does not have a run-history tool.",
    },
    summary: "Engram run history shows completed, partial, failed and cancelled Memory Space sleep runs, including pending work before and after each run.",
    skills: ["ui-engram"],
    panel: {
      autoOpen: true, title: "Engram history", placeholder: "Ask about a sleep result…" },
  }),
  defineAssist({
    id: "manage-engram-settings",
    title: "Engram settings",
    coverage: {
      level: "partial",
      notes: "The assistant can explain the controls, but clearing a safety cooldown, resuming a paused Memory Space early and re-enabling a locked coordinator require the operator on this page.",
    },
    summary: "Engram settings control scheduling, concurrency, health checks, resource pauses and per-Memory-Space sleep thresholds. Safety recovery is deliberately operator-only.",
    skills: ["ui-engram"],
    panel: {
      autoOpen: true, title: "Engram settings", placeholder: "Ask about a safeguard or setting…" },
  }),
] as const;

export default function EngramCoordinator() {
  const { pathname } = useLocation();
  const tab = engramTabForPath(pathname);
  const coordinator = useEngramCoordinator(200, true);
  const definitionId = `manage-engram-${tab}`;
  useAssistDefinitions(ENGRAM_ASSIST_DEFINITIONS, definitionId, "tab");

  const stickyHeader = (
    <ResponsiveTabHeader>
      {TAB_ORDER.map((value) => {
        const suffix = value === "overview" ? "" : `/${value}`;
        const active = tab === value;
        return (
          <ResponsiveTab key={value} asChild active={active}>
            <Link to={`/admin/engram${suffix}`} aria-current={active ? "page" : undefined}>
              {TAB_LABELS[value]}
            </Link>
          </ResponsiveTab>
        );
      })}
    </ResponsiveTabHeader>
  );

  if (coordinator.capable === false) {
    return (
      <PageShell stickyHeader={stickyHeader} fullBleedHeader>
        <div className="rounded-xl border border-border bg-card px-5 py-8 text-center">
          <p className="text-sm font-semibold text-foreground">Engram coordination is not available on this runtime.</p>
          <p className="mt-1 text-xs text-muted-foreground">Update the runtime to manage memory sleep from this page.</p>
        </div>
      </PageShell>
    );
  }

  if (coordinator.loading && coordinator.data === null) {
    return (
      <PageShell stickyHeader={stickyHeader} fullBleedHeader>
        <div className="flex min-h-64 items-center justify-center">
          <EasyLoader size="2.5rem" label="Loading Engram" />
        </div>
      </PageShell>
    );
  }

  if (coordinator.error && coordinator.data === null) {
    return (
      <PageShell stickyHeader={stickyHeader} fullBleedHeader>
        <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-5 py-6 text-center">
          <p className="text-sm font-semibold text-foreground">Engram status could not be loaded.</p>
          <p className="mt-1 text-xs text-muted-foreground">{coordinator.error}</p>
          <Button className="mt-4" size="sm" variant="outline" onClick={coordinator.refresh}>Try again</Button>
        </div>
      </PageShell>
    );
  }

  const snapshot = coordinator.data;
  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      padding="px-[var(--page-gutter)] py-4 sm:py-6"
      pageHeader={(
        <PageHeader
          icon={MoonStar}
          title={TAB_LABELS[tab]}
          titleAction={(
            <AssistExplainButton
              prompt={TAB_PROMPTS[tab]}
              title="Help with Engram"
            />
          )}
          description={TAB_DESCRIPTIONS[tab]}
        />
      )}
    >
      <div data-assist-surface={`Engram > ${TAB_LABELS[tab]}`} className="w-full">
        {coordinator.error ? (
          <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground">The latest Engram refresh failed</p>
              <p className="mt-0.5 break-words text-xs text-muted-foreground">The last known state remains visible. {coordinator.error}</p>
            </div>
            <Button type="button" size="sm" variant="outline" onClick={coordinator.refresh}>Try again</Button>
          </div>
        ) : null}
        {snapshot ? (
          tab === "history" ? (
            <EngramHistory snapshot={snapshot} />
          ) : tab === "settings" ? (
            <EngramSettings snapshot={snapshot} refresh={coordinator.refresh} />
          ) : (
            <EngramOverview snapshot={snapshot} refresh={coordinator.refresh} />
          )
        ) : null}
      </div>
    </PageShell>
  );
}
