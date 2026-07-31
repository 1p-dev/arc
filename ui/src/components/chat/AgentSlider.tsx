import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react";
import {
  useAgentList,
  useSessionGroup,
  type SessionGroupMemberRow,
} from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { acpCardSubtitle, acpHarnessAgentLike } from "@/lib/acp-harness";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { avatarPopClass } from "@/lib/avatarPop";
import {
  loadSliderHidden,
  loadSliderScroll,
  saveSliderHidden,
  saveSliderScroll,
} from "@/lib/agentSliderScroll";

/** Fixed slider height (px): card (~48) + vertical breathing room for the count
 *  badge overhang and card shadow. The container animates 0 <-> this. */
const SLIDER_H = 72;
/** Session key (colon-delimited) -> chat route path (slash-delimited). */
function keyToPath(key: string): string {
  return `/chat/${key.replaceAll(":", "/")}`;
}

/**
 * Count shown on a card's badge. Counts come from session_index.messageCount
 * (the real-counts seam: external ACP turns now feed the catalog through the
 * before_message_write guard in persistExternalTurnTranscript, so new turns
 * produce real counts). ACP children indexed BEFORE that fix carry
 * messageCount 0 despite holding a conversation -- show a deliberate stopgap
 * of 1 for those rows so the chat is visibly there; the first counted turn
 * replaces it with the real number.
 */
export function badgeCount(m: SessionGroupMemberRow): number | undefined {
  if (typeof m.count === "number" && m.count > 0) return m.count;
  if (m.key.includes(":acp:")) return 1;
  return undefined;
}

/**
 * A single session card. Module-scope (NOT inline) so it stays a stable
 * component type across the slider's live re-renders -- an inline component
 * would remount the DOM each render and swallow clicks.
 */
function SessionCard({
  m,
  agent,
  name,
  upArrow,
  subtitle,
  accent,
  onOpen,
}: {
  m: SessionGroupMemberRow;
  agent: AgentEntry;
  name: string;
  upArrow?: boolean;
  /** Overrides the description line under the name (e.g. the parent card). */
  subtitle?: string;
  /** Left-edge colour splash: blue marks the parent, amber marks a child. */
  accent?: "parent" | "child";
  onOpen: (key: string) => void;
}) {
  const accentClass =
    accent === "parent"
      ? "border-l-4 border-l-blue-400 dark:border-l-blue-500"
      : accent === "child"
        ? "border-l-4 border-l-amber-400 dark:border-l-amber-500"
        : "";
  return (
    <button
      type="button"
      onClick={() => onOpen(m.key)}
      title={m.task || m.label || name}
      className={`pointer-events-auto relative flex items-center gap-2 rounded-xl bg-card shadow-[0_1px_4px_-1px_rgba(0,0,0,0.12)] px-2.5 py-2 w-44 shrink-0 text-left transition-shadow hover:shadow-[0_2px_8px_-2px_rgba(0,0,0,0.18)] ${accentClass}`}
    >
      <img
        src={getAgentAvatarUrl(agent)}
        onError={handleAvatarError(agent)}
        alt={name}
        className={`w-8 h-8 rounded-full object-cover shrink-0 ${avatarPopClass(m.startedAt)}`}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1">
          <span className="font-medium truncate">{name}</span>
          {m.status === "running" && (
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
          )}
        </span>
        {(subtitle ?? m.label) && (
          <span className="block text-[10px] text-muted-foreground truncate">
            {subtitle ?? m.label}
          </span>
        )}
      </span>
      {upArrow && (
        <svg
          className="shrink-0 text-muted-foreground"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M19 12H5M12 19l-7-7 7-7" />
        </svg>
      )}
      {badgeCount(m) !== undefined && (
        <span
          key={badgeCount(m)}
          className="absolute -top-2 -right-2 min-w-[1.45rem] h-[1.45rem] px-1.5 rounded-full bg-primary text-[11px] font-semibold leading-[1.45rem] text-center text-primary-foreground shadow-[0_2px_6px_-1px_rgba(0,0,0,0.25)] animate-[sessionTreePop_0.35s_ease-out]"
        >
          {badgeCount(m)}
        </span>
      )}
    </button>
  );
}

/**
 * Horizontal agent-card slider docked above the chat composer. Shows the active
 * session's spawned children (newest on the LEFT, oldest on the right) plus, when
 * the active session is itself a spawned child, its parent pinned at the far left
 * (distinct, OUTSIDE the scrolling children so it never drifts off). The panel
 * animates its height 0 <-> SLIDER_H so it pushes the chat content up when cards
 * appear. Right-edge fade + left/right chevrons (only when scrollable) hint at
 * cut-off cards. Horizontal scroll position is remembered per session.
 *
 * Renders an empty (0-height) shell when there are no cards.
 */
export function AgentSlider({ sessionKey }: { sessionKey: string | null | undefined }) {
  const group = useSessionGroup(sessionKey);
  const agents = useAgentList();
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(true);
  // Hidden mode: the card row collapses to a count pill. Global preference
  // (not per-session), persisted so it survives navigation and reloads.
  const [hidden, setHidden] = useState(loadSliderHidden);
  const toggleHidden = useCallback(() => {
    setHidden((h) => {
      const next = !h;
      saveSliderHidden(next);
      return next;
    });
  }, []);

  const byKey = useMemo(() => {
    const map = new Map<string, SessionGroupMemberRow>();
    for (const member of group?.members ?? []) map.set(member.key, member);
    return map;
  }, [group]);

  const agentOf = useCallback(
    (id: string): AgentEntry =>
      agents.find((a) => a.id === id) ?? ({ id, isDefault: false } as AgentEntry),
    [agents],
  );
  const nameOf = useCallback(
    (m: SessionGroupMemberRow): string => {
      // ACP coding-harness children carry the harness id ("claude"/"codex")
      // as agentId with no embedded agent record behind it; show the product
      // name from the static harness map instead of the raw id. Keyed on the
      // session key, zero RPC.
      const harness = acpHarnessAgentLike(m.key);
      if (harness) return harness.name;
      const a = agentOf(m.agentId);
      return a.identity?.name || a.name || m.agentId;
    },
    [agentOf],
  );

  const activeKey = group?.activeKey;
  const active = activeKey ? byKey.get(activeKey) : undefined;
  const parent = active?.parentKey ? byKey.get(active.parentKey) : undefined;

  // Children of the active session, newest first (leftmost). A missing startedAt
  // sorts to the oldest end.
  const children = useMemo(() => {
    if (!activeKey) return [] as SessionGroupMemberRow[];
    return (group?.members ?? [])
      .filter((m) => m.parentKey === activeKey)
      .slice()
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  }, [group, activeKey]);

  const hasCards = !!parent || children.length > 0;

  const openSession = useCallback((key: string) => navigate(keyToPath(key)), [navigate]);

  // Overflow state -> drives the right fade + the chevrons.
  const measure = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setAtStart(true);
      setAtEnd(true);
      return;
    }
    setAtStart(el.scrollLeft <= 1);
    setAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 1);
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", measure);
      ro.disconnect();
    };
  }, [measure, hasCards, children.length]);

  // Restore the per-session scroll position when the session changes or cards
  // first appear.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !sessionKey || !hasCards) return;
    el.scrollLeft = loadSliderScroll(sessionKey);
    measure();
  }, [sessionKey, hasCards, measure]);

  // Persist scroll position (debounced).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !sessionKey) return;
    let t: number | undefined;
    const onScroll = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => saveSliderScroll(sessionKey, el.scrollLeft), 250);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      window.clearTimeout(t);
    };
  }, [sessionKey]);

  // When a NEW child appears (a freshly spawned agent), scroll to it. Newest is
  // leftmost, so reveal it at the start. Only within the SAME session and only
  // for genuinely new keys -- a session switch lets the restore effect position
  // the scroll instead of yanking to 0.
  const prevChildrenRef = useRef<{ sessionKey: string | null | undefined; keys: Set<string> }>({
    sessionKey: undefined,
    keys: new Set(),
  });
  useEffect(() => {
    const el = scrollRef.current;
    const prev = prevChildrenRef.current;
    const sameSession = prev.sessionKey === sessionKey;
    const hasNew =
      sameSession && prev.keys.size > 0 && children.some((c) => !prev.keys.has(c.key));
    prevChildrenRef.current = { sessionKey, keys: new Set(children.map((c) => c.key)) };
    if (el && hasNew) el.scrollTo({ left: 0, behavior: "smooth" });
  }, [children, sessionKey]);

  // Scroll by 80% of the scroller's CURRENT visible width -- adapts to compact /
  // squeezed / full-width views instead of a fixed card count.
  const scrollByDir = (dir: -1 | 1) => {
    const el = scrollRef.current;
    if (el) el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: "smooth" });
  };

  const cardCount = children.length + (parent ? 1 : 0);
  // The pill mirrors the SUM of the cards' own count badges (m.count), not
  // how many cards there are -- hidden mode still reflects the same "items"
  // number the badges would have shown.
  const totalCount =
    (parent ? (badgeCount(parent) ?? 0) : 0) +
    children.reduce((acc, c) => acc + (badgeCount(c) ?? 0), 0);

  if (hasCards && hidden) {
    // Collapsed: a compact pill with the cards' total item count. The bubble
    // replays the same pop the card badges use whenever that total changes
    // (keyed), so a worker spawning while hidden still catches the eye.
    // Clicking reopens.
    return (
      // Zero layout height: no strip is reserved above the composer at all.
      // The pill is absolutely positioned straddling the composer's top edge
      // (half above, half over the input). z-40 outranks the composer root's
      // z-30 (a later sibling that would otherwise paint over the overhang).
      <div className="relative z-40 h-0">
        <style>{`@keyframes sessionTreePop{0%{transform:scale(0.4)}55%{transform:scale(1.3)}100%{transform:scale(1)}}`}</style>
        {/* One navy pill: chevron inside, count on its right. Keyed by the
            count so the whole pill replays the badge pop when it changes. */}
        <button
          key={totalCount}
          type="button"
          onClick={toggleHidden}
          title={`Show agent cards (${totalCount} item${totalCount === 1 ? "" : "s"} across ${cardCount} card${cardCount === 1 ? "" : "s"})`}
          aria-label={`Show ${cardCount} agent session card${cardCount === 1 ? "" : "s"} with ${totalCount} item${totalCount === 1 ? "" : "s"}`}
          // Positioned via `top`, NOT -translate-y-1/2: the pop animation's
          // keyframes own `transform` (scale), and a class translate would be
          // dropped during the animation then snap back at its end -- the
          // "jumps up ~5px after render" glitch. -top-3 ≈ half the 1.45rem pill.
          className="pointer-events-auto absolute right-3 -top-3 flex items-center gap-1 rounded-full bg-primary text-primary-foreground pl-1.5 pr-2 h-[1.45rem] text-[11px] font-semibold shadow-[0_2px_6px_-1px_rgba(0,0,0,0.25)] hover:bg-primary/90 transition-colors animate-[sessionTreePop_0.35s_ease-out]"
        >
          <ChevronUp className="w-3.5 h-3.5" />
          {totalCount}
        </button>
      </div>
    );
  }

  return (
    <div
      className="overflow-hidden transition-[height] duration-300 ease-out"
      style={{ height: hasCards ? SLIDER_H : 0 }}
      aria-hidden={!hasCards}
    >
      <style>{`@keyframes sessionTreePop{0%{transform:scale(0.4)}55%{transform:scale(1.3)}100%{transform:scale(1)}}`}</style>
      <div className="flex items-stretch gap-2.5" style={{ height: SLIDER_H }}>
        {parent && (
          <div className="shrink-0 flex items-center">
            <SessionCard
              m={parent}
              agent={agentOf(parent.agentId)}
              name={nameOf(parent)}
              upArrow
              subtitle="Created here"
              accent="parent"
              onOpen={openSession}
            />
          </div>
        )}
        <div className="relative flex-1 min-w-0">
          <div
            ref={scrollRef}
            className={`flex items-center gap-2.5 overflow-x-auto scrollbar-none scroll-smooth h-full ${
              !atEnd
                ? "[mask-image:linear-gradient(to_right,black_85%,transparent)] [-webkit-mask-image:linear-gradient(to_right,black_85%,transparent)]"
                : ""
            }`}
          >
            {children.map((c) => (
              <SessionCard
                key={c.key}
                m={c}
                agent={agentOf(c.agentId)}
                name={nameOf(c)}
                // ACP rows: label -> cwd basename -> short id. Non-ACP rows
                // return undefined here and keep the existing m.label fallback.
                subtitle={acpCardSubtitle(c)}
                accent="child"
                onOpen={openSession}
              />
            ))}
          </div>
          {!atStart && (
            <button
              type="button"
              onClick={() => scrollByDir(-1)}
              aria-label="Scroll agents left"
              className="absolute left-0 top-1/2 -translate-y-1/2 z-20 w-10 h-10 rounded-full bg-card border border-border shadow-md flex items-center justify-center text-foreground hover:border-brand-icon/40 hover:text-brand-icon transition-all"
            >
              <ChevronLeft className="w-6 h-6" strokeWidth={2.25} />
            </button>
          )}
          {!atEnd && (
            <button
              type="button"
              onClick={() => scrollByDir(1)}
              aria-label="Scroll agents right"
              className="absolute right-0 top-1/2 -translate-y-1/2 z-20 w-10 h-10 rounded-full bg-card border border-border shadow-md flex items-center justify-center text-foreground hover:border-brand-icon/40 hover:text-brand-icon transition-all"
            >
              <ChevronRight className="w-6 h-6" strokeWidth={2.25} />
            </button>
          )}
        </div>
        {/* Hide toggle: collapse the row to the count pill. */}
        <div className="shrink-0 flex items-center">
          <button
            type="button"
            onClick={toggleHidden}
            title="Hide agent cards"
            aria-label="Hide agent cards"
            className="pointer-events-auto w-6 h-6 rounded-full bg-card shadow-[0_1px_4px_-1px_rgba(0,0,0,0.12)] flex items-center justify-center text-muted-foreground hover:text-foreground transition-colors"
          >
            <ChevronDown className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
