import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AlertCircle, Clock, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { useProject } from "@/contexts/ProjectContext";
import { useActiveAgentConversations } from "@/hooks/useActiveAgentConversations";
import { useAutomationsFeed } from "@/hooks/useAutomationsFeed";
import { useRecentRuns } from "@/hooks/useRecentRuns";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";
import { useAgentsMonitor } from "@/monitors/hooks";
import { ActiveAgentsPanel } from "./ActiveAgentsPanel";
import { BoardCard } from "./BoardCard";
import { buildBoardViewModel, formatClockShort, type BoardColumnId, type BoardViewModel } from "./board-model";
import { useSharedDashboardData } from "./DashboardDataProvider";
import { NeedsAttentionStrip } from "./NeedsAttentionStrip";
import { SevenDayChart } from "./SevenDayChart";
import { useBoardData, useBoardSystemAlerts } from "./useBoardData";
import "./board-motion.css";

const COLUMNS: ReadonlyArray<{ id: BoardColumnId; title: string; shortTitle?: string; dotBg: string }> = [
  { id: "next", title: "Next", dotBg: "bg-[hsl(var(--status-idle))]" },
  { id: "working", title: "Working", dotBg: "bg-[hsl(var(--status-running))]" },
  { id: "checking", title: "Checking", dotBg: "bg-[hsl(var(--status-warn))]" },
  { id: "done", title: "Done today", shortTitle: "Done", dotBg: "bg-[hsl(var(--status-done))]" },
];
const DEFAULT_COL_CAP = 8;
const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/** Isolated 1 s clock leaf so ticking never re-renders cards or rebuilds the model. */
function HeroClock({ active, fixedNowMs }: { active: boolean; fixedNowMs?: number }) {
  const [ms, setMs] = useState(() => fixedNowMs ?? Date.now());
  useEffect(() => {
    if (fixedNowMs !== undefined) { setMs(fixedNowMs); return; }
    if (!active) return;
    setMs(Date.now());
    const id = window.setInterval(() => { if (!document.hidden) setMs(Date.now()); }, 1_000);
    return () => window.clearInterval(id);
  }, [active, fixedNowMs]);

  const d = new Date(ms);
  return (
    <div className="flex shrink-0 items-baseline gap-2" aria-label="Current time">
      <div className="text-[17px] font-semibold leading-[22px] tracking-[-0.02em] tabular-nums text-foreground">{d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}</div>
      <div className="text-[12px] leading-[16px] text-muted-foreground">{d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}</div>
    </div>
  );
}

function useMinuteNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 60_000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

function KanbanBoardBody({
  isActive,
  forceAllProjects = false,
  automations,
  activeAgents,
  recentRuns,
}: {
  isActive: boolean;
  forceAllProjects?: boolean;
  automations: ReturnType<typeof useAutomationsFeed>;
  activeAgents: ReturnType<typeof useActiveAgentConversations>;
  recentRuns: ReturnType<typeof useRecentRuns>;
}) {
  const { enabled: projectsEnabled, allProjects, scopeProjectId } = useProject();
  const projectFilterId = !forceAllProjects && projectsEnabled && !allProjects ? scopeProjectId : null;
  const scopedConversations = useMemo(
    () => (projectFilterId ? activeAgents.conversations.filter((c) => !c.projectId || c.projectId === projectFilterId) : activeAgents.conversations),
    [activeAgents.conversations, projectFilterId],
  );
  const { data: agentsData } = useAgentsMonitor();
  const systemAlerts = useBoardSystemAlerts();
  const { extraSessionKeys, queuedSessionKeys } = useMemo(() => {
    const extra = scopedConversations.map((c) => c.sessionKey);
    const queued: string[] = [];
    for (const w of activeAgents.queue?.waiting ?? []) {
      if (w.sessionKey) { extra.push(w.sessionKey); queued.push(w.sessionKey); }
    }
    return { extraSessionKeys: extra, queuedSessionKeys: queued };
  }, [scopedConversations, activeAgents.queue]);

  const boardData = useBoardData({ enabled: isActive, extraSessionKeys, queuedSessionKeys, forceAllProjects });
  const nowMs = useMinuteNow(isActive);
  const agentsById = useMemo(() => new Map<string, AgentEntry>((agentsData?.agents ?? []).map((a) => [a.id, a])), [agentsData]);

  const viewModel = useMemo(
    () =>
      buildBoardViewModel({
        board: boardData.board,
        todoSummaries: boardData.todoSummaries,
        conversations: scopedConversations,
        queue: activeAgents.queue,
        queuedTitles: boardData.queuedTitles,
        automations: automations.cards,
        recentRuns: recentRuns.runs,
        inboxWaiting: boardData.inboxWaiting,
        agentsById,
        systemAlerts,
        nowMs,
      }),
    [boardData.board, boardData.todoSummaries, boardData.queuedTitles, boardData.inboxWaiting, scopedConversations, activeAgents.queue, automations.cards, recentRuns.runs, agentsById, systemAlerts, nowMs],
  );

  return (
    <KanbanBoardView
      viewModel={viewModel}
      hasBoard={boardData.board !== null}
      inboxHasMore={boardData.inboxHasMore}
      lastUpdatedAt={boardData.lastUpdatedAt}
      isActive={isActive}
      loading={boardData.loading && boardData.board === null}
      slow={boardData.slow}
      boardError={boardData.boardError}
      stepsError={boardData.stepsError}
      onRetry={boardData.retry}
    />
  );
}

function useBoardMoveFlip(cardOrderKey: string, isActive: boolean, boardRef: RefObject<HTMLElement | null>, cardElsRef: RefObject<Map<string, HTMLElement>>) {
  const [hitMap, setHitMap] = useState<Record<string, "move" | "done">>({});
  const prevPosRef = useRef<Map<string, { col: BoardColumnId; x: number; y: number }>>(new Map());
  const animsRef = useRef<Set<Animation>>(new Set());
  const timersRef = useRef<Map<string, number>>(new Map());

  const cancelAll = useCallback(() => {
    for (const a of animsRef.current) { try { a.cancel(); } catch { /* done */ } }
    animsRef.current.clear();
    for (const t of timersRef.current.values()) window.clearTimeout(t);
    timersRef.current.clear();
  }, []);

  useEffect(() => {
    if (!isActive) { cancelAll(); setHitMap({}); }
    const onVis = () => { if (document.hidden) { cancelAll(); setHitMap({}); } };
    document.addEventListener("visibilitychange", onVis);
    return () => { document.removeEventListener("visibilitychange", onVis); cancelAll(); };
  }, [isActive, cancelAll]);

  useLayoutEffect(() => {
    if (!isActive || document.hidden) { prevPosRef.current.clear(); return; }
    const boardEl = boardRef.current;
    if (!boardEl) return;
    const bRect = boardEl.getBoundingClientRect();
    const canAnimate = !prefersReducedMotion();
    const nextPos = new Map<string, { col: BoardColumnId; x: number; y: number }>();
    const newHits: Record<string, "move" | "done"> = {};
    for (const [id, el] of cardElsRef.current) {
      const col = el.dataset.boardCol as BoardColumnId | undefined;
      if (!col) continue;
      const r = el.getBoundingClientRect();
      const x = r.left - bRect.left + boardEl.scrollLeft;
      const y = r.top - bRect.top + boardEl.scrollTop;
      nextPos.set(id, { col, x, y });
      const prev = prevPosRef.current.get(id);
      if (canAnimate && prev && prev.col !== col && typeof el.animate === "function") {
        const dx = prev.x - x;
        const dy = prev.y - y;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
          const anim = el.animate([{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }], { duration: 380, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
          animsRef.current.add(anim);
          anim.onfinish = () => animsRef.current.delete(anim);
          anim.oncancel = () => animsRef.current.delete(anim);
          newHits[id] = col === "done" ? "done" : "move";
        }
      }
    }
    prevPosRef.current = nextPos;
    if (Object.keys(newHits).length === 0) return;
    setHitMap((p) => ({ ...p, ...newHits }));
    for (const id of Object.keys(newHits)) {
      const prevT = timersRef.current.get(id);
      if (prevT !== undefined) window.clearTimeout(prevT);
      timersRef.current.set(id, window.setTimeout(() => {
        timersRef.current.delete(id);
        setHitMap((p) => { if (!(id in p)) return p; const c = { ...p }; delete c[id]; return c; });
      }, 1_150));
    }
  }, [cardOrderKey, isActive, boardRef, cardElsRef]);

  return hitMap;
}

export function KanbanBoardView({
  viewModel,
  hasBoard = true,
  inboxHasMore = false,
  lastUpdatedAt = null,
  fixedNowMs,
  isActive = true,
  loading = false,
  slow = false,
  boardError = null,
  stepsError = null,
  onRetry,
}: {
  viewModel: BoardViewModel;
  hasBoard?: boolean;
  inboxHasMore?: boolean;
  lastUpdatedAt?: number | null;
  fixedNowMs?: number;
  isActive?: boolean;
  loading?: boolean;
  slow?: boolean;
  boardError?: string | null;
  stepsError?: string | null;
  onRetry?: () => void;
}) {
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [hoveredAgentId, setHoveredAgentId] = useState<string | null>(null);
  const [showAllNext, setShowAllNext] = useState(false);
  const [showAllDone, setShowAllDone] = useState(false);
  const [mobileCol, setMobileCol] = useState<BoardColumnId>("next");

  const boardRef = useRef<HTMLElement | null>(null);
  const colRefs = useRef<Partial<Record<BoardColumnId, HTMLDivElement | null>>>({});
  const cardElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const cardOrderKey = useMemo(() => COLUMNS.map((c) => `${c.id}:${viewModel.columns[c.id].map((card) => card.id).join(",")}`).join("|"), [viewModel.columns]);
  const hitMap = useBoardMoveFlip(cardOrderKey, isActive, boardRef, cardElsRef);

  const rawAgentFilter = selectedAgentId ?? hoveredAgentId;
  const matchedAgent = useMemo(
    () => (rawAgentFilter ? viewModel.agents.find((a) => a.agentId === rawAgentFilter) ?? null : null),
    [rawAgentFilter, viewModel.agents],
  );
  const activeAgentFilter = matchedAgent?.agentId ?? null;
  const activeAgentCardIds = useMemo(() => (matchedAgent ? new Set(matchedAgent.cardIds) : null), [matchedAgent]);

  const registerCardRef = useCallback((id: string) => (el: HTMLElement | null) => {
    if (el) cardElsRef.current.set(id, el);
    else cardElsRef.current.delete(id);
  }, []);

  const handleBoardScroll = useCallback(() => {
    const c = boardRef.current;
    if (!c) return;
    const left = c.scrollLeft + 24;
    let closest: BoardColumnId = "next";
    let best = Number.POSITIVE_INFINITY;
    for (const col of COLUMNS) {
      const el = colRefs.current[col.id];
      if (el && Math.abs(el.offsetLeft - left) < best) { best = Math.abs(el.offsetLeft - left); closest = col.id; }
    }
    setMobileCol((prev) => (prev === closest ? prev : closest));
  }, []);

  const jumpToColumn = (colId: BoardColumnId) => {
    setMobileCol(colId);
    colRefs.current[colId]?.scrollIntoView?.({ behavior: prefersReducedMotion() ? "auto" : "smooth", inline: "start", block: "nearest" });
  };

  const initialLoadFailed = Boolean(boardError) && !hasBoard;
  const initialLoading = loading && !hasBoard;
  const { runningAgents, waitingAgents, doneToday } = viewModel.hero;
  const moreBtnCls = "w-full rounded-[10px] px-2.5 py-1.5 text-left text-[11.5px] font-medium leading-[15px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

  return (
    <div className="kb-root w-full" data-kanban-board="">
      <div className="kb-page flex w-full flex-col gap-[11px]">
        <section className="kb-hero flex flex-wrap items-end justify-between gap-x-4 gap-y-1.5" aria-label="Board summary">
          <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
            <h1 className="text-[18px] font-semibold leading-[22px] tracking-[-0.02em] text-foreground">Work board</h1>
            {!initialLoadFailed && !initialLoading ? (
              <p className="flex flex-wrap items-center gap-1.5 text-[12.5px] leading-[16px] tabular-nums text-muted-foreground" data-board-subtitle="">
                <span className="kb-live-dot h-[7px] w-[7px] shrink-0 rounded-full [corner-shape:round] bg-[hsl(var(--status-done))]" aria-hidden="true" />
                <span>
                  <strong className="font-medium text-foreground">{runningAgents}</strong>{" "}
                  {runningAgents === 1 ? "agent running" : "agents running"},{" "}
                  <strong className="font-medium text-foreground">{waitingAgents}</strong> waiting,{" "}
                  <strong className="font-medium text-foreground">{doneToday}</strong> done today
                </span>
              </p>
            ) : initialLoading ? (
              <p className="text-[12.5px] leading-[16px] text-muted-foreground" data-board-subtitle="">Loading…</p>
            ) : null}
          </div>
          <HeroClock active={isActive} fixedNowMs={fixedNowMs} />
        </section>

        {initialLoadFailed ? (
          <Notice tone="warning" data-board-notice="initial-error">
            <AlertCircle className="h-4 w-4" aria-hidden="true" />
            <NoticeText>Couldn&apos;t load the board.</NoticeText>
            {onRetry ? (
              <NoticeEnd>
                <Button type="button" variant="ghost" size="sm" className="h-7 px-2.5 text-xs" onClick={onRetry}>
                  <RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />
                  Try again
                </Button>
              </NoticeEnd>
            ) : null}
          </Notice>
        ) : (
          <>
            {boardError ? (
              <Notice tone="warning" compact data-board-notice="error">
                <AlertCircle className="h-4 w-4" aria-hidden="true" />
                <NoticeText>
                  {lastUpdatedAt
                    ? `Couldn't refresh the board. Showing the update from ${formatClockShort(lastUpdatedAt)}.`
                    : "Couldn't refresh the board. Showing the last update."}
                </NoticeText>
                {onRetry ? (
                  <NoticeEnd>
                    <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={onRetry}>
                      <RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />
                      Try again
                    </Button>
                  </NoticeEnd>
                ) : null}
              </Notice>
            ) : slow ? (
              <Notice tone="neutral" compact data-board-notice="slow">
                <Clock className="h-4 w-4" aria-hidden="true" />
                <NoticeText>Refreshing the board is taking longer than usual. Keeping current cards on screen.</NoticeText>
              </Notice>
            ) : stepsError ? (
              <Notice tone="neutral" compact data-board-notice="steps-error">
                <AlertCircle className="h-4 w-4" aria-hidden="true" />
                <NoticeText>Step counts are temporarily unavailable.</NoticeText>
              </Notice>
            ) : null}

            <NeedsAttentionStrip items={viewModel.attention} hasMore={inboxHasMore} />

            <section className="kb-overview flex flex-wrap items-stretch justify-between gap-x-3 gap-y-2" aria-label="Active agents and last 7 days">
              <ActiveAgentsPanel
                agents={viewModel.agents}
                runningCount={runningAgents}
                waitingCount={waitingAgents}
                hideCounts={initialLoading}
                selectedAgentId={selectedAgentId}
                hoveredAgentId={hoveredAgentId}
                onSelectAgent={setSelectedAgentId}
                onHoverAgent={setHoveredAgentId}
              />
              <SevenDayChart days={viewModel.sevenDays} isActive={isActive} />
            </section>

            <nav className="kb-mobile-nav" aria-label="Jump to column">
              {COLUMNS.map((col) => (
                <button
                  key={col.id}
                  type="button"
                  className={cn(
                    "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full [corner-shape:round] px-[11px] text-[12px] font-medium tabular-nums shadow-surface",
                    mobileCol === col.id ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground",
                  )}
                  aria-pressed={mobileCol === col.id}
                  onClick={() => jumpToColumn(col.id)}
                >
                  <span className={cn("inline-block h-[7px] w-[7px] shrink-0 rounded-full [corner-shape:round]", col.dotBg)} aria-hidden="true" />
                  <span>{col.shortTitle ?? col.title}</span>
                  {!initialLoading ? <span>{viewModel.counts[col.id]}</span> : null}
                </button>
              ))}
            </nav>

            <section ref={boardRef} className="kb-board" aria-label="Kanban columns" onScroll={handleBoardScroll}>
              {COLUMNS.map((col) => {
                const allCards = viewModel.columns[col.id];
                let visibleCards = allCards;
                let hiddenMore = 0;
                let moreLabel = "";
                let unreturnedLabel = "";
                let expanded = false;
                let toggle: (() => void) | null = null;

                if (col.id === "next" || col.id === "done") {
                  const isExpanded = col.id === "next" ? showAllNext : showAllDone;
                  const totalCount = viewModel.counts[col.id];
                  if (!isExpanded && allCards.length > DEFAULT_COL_CAP) {
                    visibleCards = allCards.slice(0, DEFAULT_COL_CAP);
                    hiddenMore = Math.max(totalCount - visibleCards.length, allCards.length - DEFAULT_COL_CAP);
                    moreLabel = `and ${hiddenMore} more`;
                  } else if (totalCount > allCards.length) {
                    unreturnedLabel = `and ${totalCount - allCards.length} ${col.id === "next" ? "older" : "earlier today"}`;
                  }
                  if (allCards.length > DEFAULT_COL_CAP) {
                    expanded = isExpanded;
                    toggle = col.id === "next" ? () => setShowAllNext((v) => !v) : () => setShowAllDone((v) => !v);
                  }
                }

                return (
                  <div
                    key={col.id}
                    ref={(el) => { colRefs.current[col.id] = el; }}
                    className="kb-col flex min-h-[160px] min-w-0 flex-col gap-[7px] rounded-[14px] bg-[var(--kb-lane-bg)] px-2 py-[9px]"
                    data-board-column={col.id}
                  >
                    <div className="flex items-center justify-between gap-2 px-1 py-0.5">
                      <div className="flex min-w-0 items-center gap-[7px]">
                        <span className={cn("inline-block h-[7px] w-[7px] shrink-0 rounded-full [corner-shape:round]", col.dotBg)} aria-hidden="true" />
                        <h2 className="text-[12.5px] font-semibold leading-[17px] text-foreground">{col.title}</h2>
                      </div>
                      {!initialLoading ? (
                        <span className="inline-grid h-[19px] min-w-[21px] place-items-center rounded-full [corner-shape:round] bg-[var(--kb-chip-bg)] px-1.5 text-[11px] font-semibold tabular-nums text-muted-foreground" data-board-col-count={col.id}>
                          {viewModel.counts[col.id]}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex min-w-0 flex-col gap-[7px]">
                      {loading && allCards.length === 0 ? (
                        <div className="px-2 py-3 text-xs text-muted-foreground">Loading…</div>
                      ) : visibleCards.length === 0 ? (
                        <div className="px-2 py-3 text-xs text-muted-foreground">Nothing here</div>
                      ) : (
                        visibleCards.map((card) => {
                          const matches = activeAgentFilter !== null && (card.agentId === activeAgentFilter || activeAgentCardIds?.has(card.id) === true);
                          return (
                            <BoardCard
                              key={card.id}
                              card={card}
                              lit={matches}
                              dimmed={activeAgentFilter !== null && !matches}
                              hitTone={hitMap[card.id] ?? "none"}
                              cardRef={registerCardRef(card.id)}
                            />
                          );
                        })
                      )}
                      {unreturnedLabel ? (
                        <div className="px-2.5 py-1 text-[11.5px] text-muted-foreground">{unreturnedLabel}</div>
                      ) : null}
                      {toggle && !expanded && hiddenMore > 0 ? (
                        <button type="button" aria-expanded={false} className={moreBtnCls} onClick={toggle}>{moreLabel}</button>
                      ) : toggle && expanded ? (
                        <button type="button" aria-expanded={true} className={moreBtnCls} onClick={toggle}>Show fewer</button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function KanbanBoardStandalone({ isActive, forceAllProjects }: { isActive: boolean; forceAllProjects: boolean }) {
  const { enabled: projectsEnabled, ready, allProjects, scopeProjectId } = useProject();
  const scope = useMemo(() => ({ ready, projectId: forceAllProjects ? null : scopeProjectId, allProjects: forceAllProjects || (projectsEnabled && allProjects) }), [ready, scopeProjectId, projectsEnabled, allProjects, forceAllProjects]);
  const automations = useAutomationsFeed("active", scope);
  const activeAgents = useActiveAgentConversations();
  const recentRuns = useRecentRuns(scope);
  return <KanbanBoardBody isActive={isActive} forceAllProjects={forceAllProjects} automations={automations} activeAgents={activeAgents} recentRuns={recentRuns} />;
}

export function KanbanBoardHome({ isActive = true, scope }: { isActive?: boolean; scope?: "project" | "site" }) {
  const shared = useSharedDashboardData();
  const forceAllProjects = scope === "site";
  if (shared && !forceAllProjects) {
    return <KanbanBoardBody isActive={isActive} automations={shared.automations} activeAgents={shared.activeAgents} recentRuns={shared.recentRuns} />;
  }
  return <KanbanBoardStandalone isActive={isActive} forceAllProjects={forceAllProjects} />;
}

export default KanbanBoardHome;
