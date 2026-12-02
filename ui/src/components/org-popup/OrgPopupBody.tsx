import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Layers, Search, X } from "lucide-react";
import { useOpenFullMap } from "@/components/apps/useOpenFullMap";
import { Button } from "@/components/ui/button";
import { useGatewayStatus } from "@/gateway/hooks";
import { useAgentList } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { cn } from "@/lib/utils";
import { NeedCard } from "./NeedCard";
import { OrgRow, OrgRows } from "./OrgMotion";
import { OrgSearchResults } from "./OrgSearchResults";
import { OrgTreeRows } from "./OrgTreeRows";
import { RecentRows } from "./RecentRows";
import { WaitingOnOthers } from "./WaitingOnOthers";
import { ANSWERED_SHOWN_MS, rememberAnswer, rememberLeft, withAnswered, type AnsweredNeeds } from "./answered-needs";
import { buildTree, needsOf, searchSnapshot, summaryLine, waitingOnOthersOf, type OrgNeed } from "./org-model";
import { flattenOpen, initiallyOpen, initiallyUnfolded } from "./org-tree";
import { useHeldValue } from "./useHeldValue";
import { useOrgActions } from "./useOrgActions";
import { useOrgSnapshot } from "./useOrgSnapshot";

const isField = (target: EventTarget | null): boolean => target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

/**
 * The organisation pop-up: the questions agents asked you through the operator
 * inbox (with answer buttons), the chats that spoke last, and the organisation
 * as an outline whose rows show the latest and open down. It opens from the last
 * snapshot with no spinner and refreshes behind it. Each parent shows at most 24
 * chats, the rest behind a row that opens them in place (`org-tree.ts`); what the
 * person opened stays open from read to read.
 *
 * The screen never moves under input (operator, 21:51): while a text field has focus
 * or the pointer is over the rows, a live update waits and applies when the
 * person is done. Rows that are added, removed or reordered are animated (`OrgMotion`).
 * A card answered here says so for a moment and then leaves (`answered-needs.ts`);
 * while a box has focus its leaving waits too, so the box being typed in never moves.
 */
export default function OrgPopupBody({ sessionKey, onClose, sheet = false }: { sessionKey: string; onClose: () => void; sheet?: boolean }) {
  const { snapshot, failed, refreshFailed, retry } = useOrgSnapshot(sessionKey, true);
  const { status } = useGatewayStatus();
  const agents = useAgentList();
  const actions = useOrgActions(onClose);
  const [query, setQuery] = useState("");
  const [typing, setTyping] = useState(false);
  const [over, setOver] = useState(false);
  const [openKeys, setOpenKeys] = useState<Set<string> | null>(null);
  const [unfoldedKeys, setUnfoldedKeys] = useState<Set<string> | null>(null);
  // What was answered here, and which of those cards have since left (`answered-needs.ts`).
  const [answered, setAnswered] = useState<AnsweredNeeds>(() => new Map());
  const [left, setLeft] = useState<ReadonlySet<string>>(() => new Set());
  const { value: shown, pending } = useHeldValue(snapshot, typing || over);
  // An answered card's leaving waits while a box has focus, as a live change does; the pointer does not hold it,
  // since the person's own answer is what moves it.
  const { value: shownLeft } = useHeldValue(left, typing);
  const rootRef = useRef<HTMLDivElement>(null);
  const leaveTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = leaveTimers.current;
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, []);
  // A focused box that leaves the page (its card says Answered) sends no blur. A hold is only ever tested against a
  // live change or an answer, so ask where focus is when one arrives: a hold never outlives its box.
  useEffect(() => {
    if (!typing) return;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !rootRef.current?.contains(active) || !isField(active)) setTyping(false);
  }, [typing, snapshot, answered]);

  const onAnswered = useCallback((need: OrgNeed, answer: string) => {
    setAnswered((previous) => rememberAnswer(previous, need, answer));
    const timer = setTimeout(() => {
      leaveTimers.current.delete(timer);
      setLeft((previous) => rememberLeft(previous, need.id));
    }, ANSWERED_SHOWN_MS);
    leaveTimers.current.add(timer);
  }, []);

  const agentOf = useCallback(
    (agentId: string): AgentEntry => agents.find((agent) => agent.id === agentId) ?? ({ id: agentId, isDefault: false } as AgentEntry),
    [agents],
  );
  const openFullMap = useOpenFullMap(sessionKey);
  const tree = useMemo(() => buildTree(shown?.sessions ?? []), [shown]);
  const needs = useMemo(() => withAnswered(shown ? needsOf(shown) : [], answered, shownLeft), [shown, answered, shownLeft]);
  const unanswered = needs.filter((need) => !answered.has(need.id)).length;
  const others = useMemo(() => (shown ? waitingOnOthersOf(shown) : []), [shown]);
  const open = useMemo(() => openKeys ?? initiallyOpen(tree, sessionKey), [openKeys, tree, sessionKey]);
  const unfolded = useMemo(() => unfoldedKeys ?? initiallyUnfolded(tree, sessionKey), [unfoldedKeys, tree, sessionKey]);
  const rows = useMemo(() => flattenOpen(tree, open, unfolded), [tree, open, unfolded]);
  const q = query.trim();
  const results = useMemo(() => (shown && q ? searchSnapshot(shown, q) : null), [shown, q]);
  const summary = shown
    ? summaryLine(shown.sessions, { needs: unanswered, needsMore: shown.needsTruncated, others: others.length, othersMore: shown.waitingTruncated })
    : "";
  const now = Date.now();

  const toggle = (key: string) => {
    const next = new Set(open);
    if (!next.delete(key)) next.add(key);
    setOpenKeys(next);
  };
  const fold = (parent: string) => {
    const next = new Set(unfolded);
    if (!next.delete(parent)) next.add(parent);
    setUnfoldedKeys(next);
  };
  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && query) {
      // The first Escape ends the search; the pop-up closes on the next.
      event.stopPropagation();
      event.preventDefault();
      setQuery("");
      // Escape ends the input, so what waited applies.
      event.currentTarget.blur();
    }
  };
  // Full map opens Live arc where the person chose: the preview pane by default, never a page in this window.
  const fullMap = () => {
    onClose();
    void openFullMap();
  };

  return (
    <div
      ref={rootRef}
      data-testid="org-popup"
      // A fixed height, not a maximum: a search that finds one row must not move the box the person is typing in.
      className={cn("flex min-h-0 flex-col", sheet ? "h-[72dvh]" : "h-[min(640px,calc(100dvh-9rem))]")}
      onFocusCapture={(event) => isField(event.target) && setTyping(true)}
      onBlurCapture={(event) => isField(event.target) && !isField(event.relatedTarget) && setTyping(false)}
    >
      <div className="flex shrink-0 items-center gap-2 px-4 pb-1.5 pt-3">
        <h2 className="mr-auto text-[15px] font-semibold">Organisation</h2>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <i aria-hidden className={cn("h-1.5 w-1.5 rounded-full", status === "connected" ? "bg-[hsl(var(--status-done))]" : "bg-muted-foreground/50")} />
          {status === "connected" ? "Live" : "Offline"}
        </span>
        <Button type="button" variant="ghost" size="icon" className="h-8 w-8" aria-label="Close" onClick={onClose}>
          <X className="h-4 w-4" aria-hidden />
        </Button>
      </div>
      <label className="mx-3 mb-2 flex h-10 shrink-0 items-center gap-2 rounded-full bg-muted px-3.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring">
        <Search className="h-4 w-4 shrink-0" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onSearchKey}
          placeholder="Search agents, sessions, chats"
          aria-label="Search the organisation"
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
        />
      </label>

      <div
        data-testid="org-popup-body"
        className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-2.5 overflow-x-hidden overflow-y-auto px-2 pb-1"
        onPointerEnter={() => setOver(true)}
        onPointerLeave={() => setOver(false)}
      >
        {!shown ? (
          <div role="status" className="px-2 py-8 text-center text-[13px] text-muted-foreground space-y-2">
            <p>{failed ? "The organisation could not be read. Close this and try again." : "Reading the organisation…"}</p>
            {failed && retry ? (
              <Button type="button" variant="outline" size="sm" onClick={retry}>
                Retry
              </Button>
            ) : null}
          </div>
        ) : results ? (
          <OrgSearchResults query={q} result={results} now={now} agentOf={agentOf} onOpen={actions.open} />
        ) : (
          <>
            {refreshFailed && retry ? (
              <div
                role="alert"
                data-testid="org-popup-refresh-error"
                className="mx-1 flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
              >
                <span>Couldn&rsquo;t refresh organisation status.</span>
                <button
                  type="button"
                  onClick={retry}
                  className="shrink-0 rounded-full border border-destructive/40 bg-card px-2 py-0.5 text-[11px] font-semibold text-foreground hover:bg-accent cursor-pointer"
                >
                  Retry
                </button>
              </div>
            ) : null}
            {/* Kept once something was answered here, so the last card leaves by its own exit. */}
            {needs.length > 0 || answered.size > 0 ? (
              <section aria-label="Needs you">
                <h3 className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {unanswered > 0 ? `Needs you · ${unanswered}${shown.needsTruncated ? "+" : ""}` : "Needs you"}
                </h3>
                <OrgRows className="grid grid-cols-[minmax(0,1fr)] gap-2">
                  {needs.map((need) => (
                    <OrgRow key={need.id} id={`need:${need.id}`}>
                      <NeedCard
                        need={need}
                        now={now}
                        actions={actions}
                        answered={answered.get(need.id)?.answer ?? null}
                        onAnswered={onAnswered}
                      />
                    </OrgRow>
                  ))}
                  {needs.length === 0 ? (
                    <OrgRow key="needs-none" id="needs:none">
                      <p data-testid="org-needs-none" className="px-2 py-1 text-[13px] text-muted-foreground">
                        Nothing else needs you.
                      </p>
                    </OrgRow>
                  ) : null}
                </OrgRows>
              </section>
            ) : null}
            <RecentRows recent={shown.recent} now={now} agentOf={agentOf} onOpen={actions.open} />
            <WaitingOnOthers rows={others} more={shown.waitingTruncated} now={now} onOpen={actions.open} />
            <section aria-label={shown.inArc ? "Organisation" : "This chat's team"}>
              <h3 className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {shown.inArc ? "Organisation" : "This chat's team"}
              </h3>
              <div role="tree">
                <OrgTreeRows rows={rows} currentKey={sessionKey} now={now} agentOf={agentOf} onToggle={toggle} onOpen={actions.open} onFold={fold} />
              </div>
            </section>
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2.5 border-t border-[hsl(var(--divider))] px-3 py-2.5">
        <span data-testid="org-popup-summary" className="min-w-0 flex-1 truncate text-xs tabular-nums text-muted-foreground">
          {pending ? "New activity, shown when you finish" : summary}
        </span>
        <Button type="button" size="sm" className="h-8 shrink-0 px-3 text-[13px]" onClick={fullMap}>
          <Layers aria-hidden /> Open full map
        </Button>
      </div>
    </div>
  );
}
