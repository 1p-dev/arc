import { useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { AlertCircle, MoonStar, RefreshCw, Unplug } from "lucide-react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";

import EmptyState from "@/components/EmptyState";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { EngramHistory } from "@/components/engram/EngramHistory";
import { EngramOverview } from "@/components/engram/EngramOverview";
import { EngramSettings } from "@/components/engram/EngramSettings";
import { ENGRAM_ACTION_BUTTON_CLASS } from "@/components/engram/engram-classes";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useEngramCoordinator } from "@/hooks/useEngramCoordinator";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";
import { engramTabForPath, type EngramTab } from "@/lib/engram-route";
import { cn } from "@/lib/utils";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";

/**
 * Admin › Memory › Engram (`/admin/engram`, `/history`, `/settings`): the
 * global control for Memory Space sleep. Every tab has the same frame: the tab
 * strip, the header (Engram, the tab's one line, Refresh), then the tab's
 * sections, so the three read as one page.
 */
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

/** Each tab says what it does in one line; Overview's also says what Engram is. */
const ENGRAM_TAB_DESCRIPTIONS: Record<EngramTab, string> = {
  overview: "Engram sorts each Memory Space's new notes into its long-term memory while the space sleeps. This is what it is doing now.",
  history: "Every sleep run Engram has finished, how it ended and what it cleared, so a failure can be traced to its run.",
  settings: "When Engram lets a Memory Space sleep, how many sleep at once, and how it recovers when runs fail.",
};

const ENGRAM_ASSIST_DEFINITIONS = [
  defineAssist({
    id: "manage-engram-overview",
    title: "Engram overview",
    coverage: {
      level: "partial",
      notes: "The assistant can queue a Memory Space sleep run; queue cancellation and overriding a low-capacity pause remain operator controls on this page.",
    },
    summary: "The Engram overview shows whether the sleep coordinator is running, paused or safety-locked, what is sleeping and waiting, and every Memory Space it looks after with its schedule.",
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

/** The shape of what is coming, shown only once a load has lasted 300 ms (ui-design). */
function EngramPageSkeleton() {
  return (
    <div className="space-y-10" aria-busy="true" aria-label="Loading Engram">
      <div className="space-y-4">
        <Skeleton className="h-6 w-24 rounded-md" />
        <div className="space-y-5 rounded-xl bg-card px-4 py-4 shadow-surface sm:px-5">
          <Skeleton className="h-4 w-64 max-w-full rounded-md" />
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {[0, 1, 2, 3].map((stat) => (
              <div key={stat} className="space-y-2">
                <Skeleton className="h-3 w-20 rounded-md" />
                <Skeleton className="h-7 w-12 rounded-md" />
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="space-y-4">
        <Skeleton className="h-6 w-40 rounded-md" />
        <div className={SECTION_LIST_CLASS}>
          {[0, 1, 2].map((row) => (
            <div key={row} className="space-y-2 px-4 py-4 sm:px-5">
              <Skeleton className="h-4 w-48 rounded-md" />
              <Skeleton className="h-3 w-72 max-w-full rounded-md" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function EngramCoordinator() {
  const { pathname } = useLocation();
  const tab = engramTabForPath(pathname);
  const coordinator = useEngramCoordinator(200, true);
  const definitionId = `manage-engram-${tab}`;
  useAssistDefinitions(ENGRAM_ASSIST_DEFINITIONS, definitionId, "tab");
  const [refreshing, setRefreshing] = useState(false);
  // Each press of the header's Refresh: the tabs read their own lists again on it.
  const [refreshSignal, setRefreshSignal] = useState(0);
  const firstLoad = coordinator.loading && coordinator.data === null && coordinator.capable !== false;
  const showSkeleton = useDelayedTrue(firstLoad, LOADER_DELAY_MS);

  const refreshAll = () => {
    setRefreshing(true);
    coordinator.refresh();
    setRefreshSignal((value) => value + 1);
    window.setTimeout(() => setRefreshing(false), 350);
  };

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

  const pageHeader = (
    <PageHeader
      icon={MoonStar}
      title="Engram"
      titleAction={<AssistExplainButton prompt={TAB_PROMPTS[tab]} title="Help with Engram" />}
      description={ENGRAM_TAB_DESCRIPTIONS[tab]}
      actions={
        coordinator.capable === false ? undefined : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="relative h-8 gap-1.5 px-3 text-xs"
            disabled={refreshing || firstLoad}
            onClick={refreshAll}
          >
            {/* A 44px press on a touch screen, as the Fold Community page's has. */}
            <span aria-hidden="true" className="absolute inset-x-0 -inset-y-1.5 hidden [@media(pointer:coarse)]:block" />
            <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
            Refresh
          </Button>
        )
      }
    />
  );

  const snapshot = coordinator.data;
  let body: ReactNode;
  if (coordinator.capable === false) {
    body = (
      <EmptyState
        size="lg"
        icon={Unplug}
        title="Engram is not available here"
        description="This runtime cannot run Engram's memory sleep. Update it to manage sleep from this page."
      />
    );
  } else if (snapshot === null && coordinator.error) {
    body = (
      <EmptyState
        size="lg"
        icon={AlertCircle}
        title="Could not read Engram's state"
        description={coordinator.error}
        action={
          <Button type="button" size="sm" variant="outline" className={ENGRAM_ACTION_BUTTON_CLASS} onClick={coordinator.refresh}>
            <RefreshCw aria-hidden="true" className="h-4 w-4" />
            Try again
          </Button>
        }
      />
    );
  } else if (snapshot === null) {
    body = showSkeleton ? <EngramPageSkeleton /> : null;
  } else {
    body = (
      <>
        {coordinator.error ? (
          <Notice role="alert" tone="warning" accent>
            <AlertCircle aria-hidden="true" />
            <NoticeTitle>Could not refresh</NoticeTitle>
            <NoticeText>Showing the last state Engram reported. {coordinator.error}</NoticeText>
            <NoticeEnd>
              <Button type="button" size="sm" variant="outline" className={ENGRAM_ACTION_BUTTON_CLASS} onClick={coordinator.refresh}>Try again</Button>
            </NoticeEnd>
          </Notice>
        ) : null}
        {tab === "history" ? (
          <EngramHistory snapshot={snapshot} refreshSignal={refreshSignal} />
        ) : tab === "settings" ? (
          <EngramSettings snapshot={snapshot} refresh={coordinator.refresh} />
        ) : (
          <EngramOverview snapshot={snapshot} refresh={coordinator.refresh} refreshSignal={refreshSignal} />
        )}
      </>
    );
  }

  return (
    <PageShell stickyHeader={stickyHeader} fullBleedHeader pageHeader={pageHeader}>
      <div className="space-y-10" data-engram-page data-assist-surface={`Engram > ${TAB_LABELS[tab]}`}>
        {body}
      </div>
    </PageShell>
  );
}
