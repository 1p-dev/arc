import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAgentList, type SessionGroupMemberRow } from "@/monitors/hooks";
import { useSessionTeam, type SessionTeam } from "@/hooks/useSessionTeam";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePresentation } from "@/contexts/PresentationContext";
import type { AgentEntry } from "@/monitors/agents";
import { acpCardSubtitle, acpHarnessAgentLike } from "@/lib/acp-harness";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { formatRelative } from "@/lib/automations";
import { formatDurationSpan } from "@/lib/duration";
import { cn } from "@/lib/utils";
import { useOpenChat } from "@/hooks/useOpenChat";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import {
  AVATAR_STACK_ACTIVE_CLASS,
  AVATAR_STACK_BUTTON_CLASS,
  AVATAR_STACK_FACE_CLASS,
  AVATAR_STACK_LIFTED_FACE_CLASS,
} from "@/lib/avatarStack";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { SESSION_PILL_CLASS, SessionRoleBadge, SessionTeamRows, sessionPlace } from "@/components/chat/SessionPlace";
import { ShowHelpersButton, hasTeamLevels } from "@/components/chat/ShowHelpersButton";
import { AVATAR_PX, OVERLAP, SPACED, facesThatFit, facesWidth, useFacesRoom } from "@/components/chat/strip-fit";
import { useFreshHoverDelay } from "@/components/ui/fresh-hover-intent";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { RosterFaces } from "@/components/sharing/RosterFaces";
import { useChatShares } from "@/components/sharing/useChatShares";

/** How far (px) the avatars hang below the strip, over the composer's top
 *  edge, so they read as attached to the input. Just under a quarter of the avatar:
 *  the operator judged a half-and-half straddle too low and tuned it by eye. */
const OVERHANG_PX = 7;
/** In-flow strip height (px). Zero: the strip reserves no band of its own
 *  above the composer, the faces simply overhang the transcript's bottom edge
 *  (operator, 2026-09-14: the reserved row read as padding on top of the
 *  input). The transcript's last line can sit under the faces at the right
 *  when scrolled to the end; that was the trade the operator chose. */
const STRIP_H = 0;
/** Avatars shown before the rest collapse into a "+N" overflow button; fewer where the strip is too narrow for them
 *  (strip-fit.ts). */
const MAX_VISIBLE = 8;
/**
 * How many helpers the strip asks the gateway for, most recent first. The
 * strip's own rule (arrangeStrip) is that a face older than STALE_AFTER_MS
 * retires to the "+N" list; it does not vanish. So the read must not be the
 * gateway's default window, which is the same day and hands the strip nothing
 * once a chat's last helper is a day old: the strip then stood empty above a
 * chat with twenty-seven helpers (tenant-1a2b3c4e, 2026-09-17). Sixty-four is the
 * gateway's own page size, and past it the tree modal is the surface.
 */
export const STRIP_HELPER_LIMIT = 64;

/** Session key (colon-delimited) -> chat route path (slash-delimited). */

/**
 * Message count shown in an avatar's popup. Counts come from
 * session_index.messageCount (the real-counts seam: external ACP turns now feed
 * the catalog through the before_message_write guard in
 * persistExternalTurnTranscript, so new turns produce real counts). ACP children
 * indexed BEFORE that fix carry messageCount 0 despite holding a conversation --
 * show a deliberate stopgap of 1 for those rows so the chat is visibly there;
 * the first counted turn replaces it with the real number.
 */
export function memberMessageCount(m: SessionGroupMemberRow): number | undefined {
  if (typeof m.count === "number" && m.count > 0) return m.count;
  if (m.key.includes(":acp:")) return 1;
  return undefined;
}

/** Operator-facing wording for the subagent registry's status vocabulary. */
export function memberStatusLabel(status: string | undefined): string | undefined {
  switch (status) {
    case "running":
      return "Working";
    case "waiting":
      return "Waiting";
    case "done":
      return "Finished";
    case "failed":
      return "Failed";
    case "timeout":
      return "Timed out";
    case "killed":
      return "Stopped";
    default:
      return undefined;
  }
}

/**
 * One pass over the children that decides the whole row for a given moment,
 * so the render on page load and every later tick of the tidy clock agree
 * (operator: "a single function that checks the items"). The inputs are
 * absolute times from the subagent registry: `startedAt`, and `endedAt` from
 * the live run or the timing persisted on the session entry.
 *
 * - Active: working now, or stopped within ACTIVE_LINGER_MS. An active face
 *   slides out to its own space, clear on both sides; the rest overlap.
 *   Working again resets the window: `running` wins over any old `endedAt`,
 *   and the registry writes a fresh `endedAt` when the agent next stops.
 * - Order on the bar: by latest activity, nearest the parent first. A working
 *   agent counts as active now, so it leads whatever its spawn time; then the
 *   most recently finished; ties by spawn time, newest first. The same order
 *   as the "+N" list, so a face crossing the cap keeps its neighbours.
 * - Stale: last activity more than STALE_AFTER_MS ago. A stale face leaves
 *   the row for the "+N" list whatever its recency rank; a working face
 *   never does.
 * - The "+N" list is ordered by latest activity, a working agent first.
 */
export const ACTIVE_LINGER_MS = 5 * 60_000;
export const STALE_AFTER_MS = 24 * 60 * 60_000;

export function isRecentlyActive(m: SessionGroupMemberRow, now: number): boolean {
  if (m.status === "running") return true;
  return typeof m.endedAt === "number" && now - m.endedAt < ACTIVE_LINGER_MS;
}

export function isStale(m: SessionGroupMemberRow, now: number): boolean {
  if (m.status === "running") return false;
  const last = m.endedAt ?? m.startedAt;
  return typeof last === "number" && now - last > STALE_AFTER_MS;
}

/** When the member was last doing something: now if working, else when it
 *  stopped, else when it started. */
export function lastActiveAt(m: SessionGroupMemberRow, now: number): number {
  if (m.status === "running") return now;
  return m.endedAt ?? m.startedAt ?? 0;
}

export interface StripArrangement<T> {
  /** Faces in the row, newest first, at most `limit`. */
  visible: T[];
  /** Everything in the "+N" list, the overflow past the cap and the stale,
   *  ordered by latest activity. */
  overflow: T[];
  /** Per visible face: has its own space rather than the overlap. */
  spaced: boolean[];
}

export function arrangeStrip<T extends { m: SessionGroupMemberRow }>(
  children: T[],
  now: number,
  limit = MAX_VISIBLE,
): StripArrangement<T> {
  const fresh = children.filter((c) => !isStale(c.m, now));
  const stale = children.filter((c) => isStale(c.m, now));
  const byLatest = (a: T, b: T) =>
    lastActiveAt(b.m, now) - lastActiveAt(a.m, now) || (b.m.startedAt ?? 0) - (a.m.startedAt ?? 0);
  const ranked = [...fresh].sort(byLatest);
  const visible = ranked.slice(0, limit);
  return {
    visible,
    overflow: [...ranked.slice(limit), ...stale].sort(byLatest),
    spaced: visible.map((c) => isRecentlyActive(c.m, now)),
  };
}

/** How often the strip re-reads the clock and runs arrangeStrip again while
 *  it has members, so a face folds back once its window has closed and a
 *  day-old one retires to the list without any event arriving. One interval
 *  for the whole strip, cleared when it empties or unmounts. */
/** How long after a chat change the strip waits before coming in: the chat's
 *  own transition settles first (operator, 2026-09-16: "delay the agent list
 *  coming in", then 200 ms; 140 ms since the 30 % trim of 2026-09-16). The container and
 *  every face hold invisible until then. */
const STRIP_APPEAR_DELAY_MS = 140;
/** Gap between one face's entrance and the next. */
const FACE_APPEAR_STAGGER_MS = 32;
export const TIDY_INTERVAL_MS = 5_000;

/**
 * A team, flattened to the member list the strip reasons over.
 *
 * The lead chain, the chat itself and its helpers, in that order and with no
 * duplicates. Exported because the parity test feeds one payload through this
 * and through the modal's layout and asserts they agree; a strip and a modal
 * that disagree about the member set is the drift one hook exists to prevent.
 */
export function teamMembers(team: SessionTeam | null | undefined): SessionGroupMemberRow[] {
  if (!team) return [];
  const seen = new Set<string>();
  const out: SessionGroupMemberRow[] = [];
  for (const row of [...team.leads, ...(team.current ? [team.current] : []), ...team.helpers.active]) {
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    out.push(row);
  }
  return out;
}

/** What one avatar stands for: the member row plus its resolved display facts. */
export interface StripMember {
  m: SessionGroupMemberRow;
  agent: AgentEntry;
  name: string;
  /** The parent chat (the active session was spawned from it). */
  isParent: boolean;
  /** Short line under the name: the chat's own title, or the ACP subtitle. */
  summary?: string;
  /** One sentence saying what the chat is for, from the agent that spawned it. */
  description?: string;
  /** The fuller task text, when it says more than the summary. */
  task?: string;
}

/**
 * The lines under a member's name, the same on the strip's tooltip, in the
 * "+N" list and on the map (operator rulings 2026-09-15: title and a
 * truncated description everywhere; the spawning agent names the chat, so
 * that name is what the popup shows). The chat's own title leads, then the
 * description it was given, then the task when it says more. The spawn label
 * is a machine handle -- "team-chat-main-9535a455" -- and is only shown when
 * there is no title to show instead. A parent with no title keeps its
 * one-line explanation.
 */
export function summarise(
  m: SessionGroupMemberRow,
  isParent: boolean,
): Pick<StripMember, "summary" | "description" | "task"> {
  const title = m.displayName?.trim() || undefined;
  if (isParent && !title) return { summary: "This chat was started from there." };
  // An ACP chat's working directory and the spawn label are machine facts:
  // they name the chat only while it has no name of its own.
  const machine = acpCardSubtitle(m) || m.label?.trim() || undefined;
  const description = m.description?.trim() || undefined;
  const task = m.task?.trim() || undefined;
  const summary = title || machine || task;
  // A working directory a title pushed off the first line is still worth
  // showing, so it keeps the line the task would have had.
  const displacedCwd = title && acpCardSubtitle(m) !== title ? acpCardSubtitle(m) : undefined;
  const under = task && task !== summary ? task : displacedCwd;
  return {
    summary,
    description: description !== summary ? description : undefined,
    task: under && under !== summary && under !== description ? under : undefined,
  };
}

/**
 * The "when" and "how long" of a member for its popup, from the registry's
 * absolute times: "Working, started 3m ago" / "Finished 2h ago" / "Started
 * yesterday" (no end recorded), then the total time it was active.
 */
export function memberTimeline(m: SessionGroupMemberRow, now: number): string[] {
  const out: string[] = [];
  if (m.status === "running") {
    out.push(typeof m.startedAt === "number" ? `Working, started ${formatRelative(m.startedAt, now)}` : "Working");
  } else if (typeof m.endedAt === "number") {
    out.push(`${memberStatusLabel(m.status) ?? "Finished"} ${formatRelative(m.endedAt, now)}`);
  } else if (typeof m.startedAt === "number") {
    out.push(`Started ${formatRelative(m.startedAt, now)}`);
  } else if (memberStatusLabel(m.status)) {
    out.push(memberStatusLabel(m.status)!);
  }
  if (typeof m.runtimeMs === "number" && m.runtimeMs > 0) {
    out.push(`${formatDurationSpan(m.runtimeMs, "elapsed")} active`);
  }
  return out;
}

/**
 * The popup body shared by the hover tooltip and the overflow list: name, the
 * job it is doing, then when, how long, and the message count.
 */
export function MemberDetail({ member, now }: { member: StripMember; now: number }) {
  const { m, agent, name, isParent, summary, description, task } = member;
  const count = memberMessageCount(m);
  const meta = [
    ...memberTimeline(m, now),
    count !== undefined ? `${count} message${count === 1 ? "" : "s"}` : undefined,
  ].filter(Boolean);
  // In an arc every face may be the same agent, so the card says which session
  // this is, top to bottom: the role beside the name, the position's label
  // (what tells one specialist from another), the title, then the teams. A
  // chat outside an arc has none of them and reads as it always did.
  const label = sessionPlace(m)?.label;
  return (
    <div className="flex w-60 max-w-[calc(100vw-2rem)] items-start gap-3 py-1 text-left">
      <img
        src={getAgentAvatarUrl(agent)}
        onError={handleAvatarError(agent)}
        alt=""
        className="h-8 w-8 shrink-0 rounded-full object-cover"
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-sm font-semibold leading-5 text-popover-foreground">{name}</span>
          {/* The one detail popup the strip and the team map share, so a
              teammate that runs on another installation is marked in both.
              `agentOf` synthesises a row for an id the roster has no entry for,
              which carries no execution kind: undescribed is not remote, so it
              is correctly unmarked rather than guessed at. */}
          {isRemoteAgent(agent) && <RemoteAgentBadge />}
          {isParent && <span className={SESSION_PILL_CLASS}>Parent chat</span>}
          <SessionRoleBadge session={m} />
        </div>
        {label && (
          <div data-session-label className="mt-0.5 break-words text-xs font-medium leading-4 text-popover-foreground">
            {label}
          </div>
        )}
        {summary && summary !== label && (
          <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{summary}</div>
        )}
        <SessionTeamRows session={m} />
        {description && (
          <div className="mt-1 line-clamp-3 text-xs leading-4 text-muted-foreground">{description}</div>
        )}
        {task && (
          <div className="mt-1 line-clamp-2 text-xs leading-4 text-muted-foreground">{task}</div>
        )}
        {meta.length > 0 && (
          <div className="mt-1 flex items-center gap-1.5 text-xs leading-4 text-muted-foreground">
            {m.status === "running" && (
              <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
            )}
            <span className="truncate">{meta.join(" · ")}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The house avatar-stack chrome (`lib/avatarStack.ts`, shared with the Player One
 * Sidekick panel's header) plus this surface's own stacking. Each anchor carries
 * its own layer because the strip container deliberately forms no stacking
 * context: at rest z-40 sits above the composer root (z-30) and the phone's
 * ribbon band (z-0); hovered, focused or open it goes to z-50 so its grown
 * face rises above its overlapping neighbours.
 */
const AVATAR_BUTTON_CLASS =
  `${AVATAR_STACK_BUTTON_CLASS} z-40 hover:z-50 focus-visible:z-50 data-[state=open]:z-50`;
/** The permanently lifted anchor (the parent chat) stays a layer above. */
const AVATAR_LIFTED_BUTTON_CLASS = "z-50";

/**
 * One avatar in the strip. Module-scope (NOT inline) so it stays a stable
 * component type across the strip's live re-renders -- an inline component
 * would remount the DOM each render and swallow clicks.
 */
function MemberAvatar({
  member,
  lifted,
  rowClass,
  now,
  appearIndex = 0,
  onOpen,
  onTooltipOpen,
}: {
  member: StripMember;
  /** Hold the hover lift permanently (the parent chat). */
  lifted?: boolean;
  /** This face's place in the entrance: each one blurs in a beat after the
   *  one before, so a strip of faces surfaces as a cascade rather than a
   *  block (operator, 2026-09-16: "fade the agents in a bit smoother"). */
  appearIndex?: number;
  /** The anchor's place in the row: its overlap or its own space. */
  rowClass?: string;
  /** The strip's tidy clock, for the popup's relative times. */
  now: number;
  onOpen: (key: string) => void;
  /** Fires as this face's tooltip opens, so the "+N" list can close. */
  onTooltipOpen?: () => void;
}) {
  const { m, agent, name } = member;
  const running = m.status === "running";
  return (
    <Tooltip
      onOpenChange={(next) => {
        if (next) onTooltipOpen?.();
      }}
    >
      <TooltipTrigger asChild>
        <button
          type="button"
          data-flip-key={m.key}
          // Before focus leaves the composer for this face, so its focus
          // halo holds through the chat swap (as a sidebar row's click does).
          onPointerDown={(event) => preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument)}
          onClick={() => onOpen(m.key)}
          className={cn(AVATAR_BUTTON_CLASS, lifted && AVATAR_LIFTED_BUTTON_CLASS, rowClass)}
        >
          {/* cn(), not string concatenation: the lifted class must REPLACE the
              face's resting inset, and only tailwind-merge drops the loser. */}
          <span className={cn(AVATAR_STACK_FACE_CLASS, lifted && AVATAR_STACK_LIFTED_FACE_CLASS, running && AVATAR_STACK_ACTIVE_CLASS)}>
            <img
              src={getAgentAvatarUrl(agent)}
              onError={handleAvatarError(agent)}
              alt={name}
              className="agent-face-appear h-full w-full rounded-full object-cover"
              style={{ animationDelay: `${STRIP_APPEAR_DELAY_MS + Math.min(appearIndex, 8) * FACE_APPEAR_STAGGER_MS}ms` }}
            />
            {/* The rotating ring (`.avatar-activity-ring`, index.css) is the
                visible cue; the text is the non-visual one. */}
            {running && (
              <>
                <span aria-hidden className="avatar-activity-ring" />
                <span className="sr-only">, working</span>
              </>
            )}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" arrow className="p-3">
        <MemberDetail member={member} now={now} />
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The "+N" button past MAX_VISIBLE. A click opens a nub popover listing the
 * hidden members as rows; a row opens that chat.
 */
function OverflowAvatars({
  members,
  rowClass,
  now,
  onOpen,
  open,
  onOpenChange,
}: {
  members: StripMember[];
  rowClass?: string;
  now: number;
  onOpen: (key: string) => void;
  /** Held by the strip, which closes the list when any tooltip opens
   *  (operator, 2026-09-15). */
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-flip-key="+more"
          className={cn(AVATAR_BUTTON_CLASS, rowClass)}
          aria-label={`${members.length} more agent${members.length === 1 ? "" : "s"}`}
        >
          <span className={`${AVATAR_STACK_FACE_CLASS} text-[10px] font-semibold text-muted-foreground`}>
            +{members.length}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" arrow className="w-auto p-1.5">
        <ul className="max-h-72 overflow-y-auto">
          {members.map((member) => (
            <li key={member.m.key}>
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onOpen(member.m.key);
                }}
                className="w-full rounded-lg px-1.5 hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
              >
                <MemberDetail member={member} now={now} />
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Slides the row's anchors from where they were to where they are after a
 * re-render (FLIP): the layout changes at once -- an agent moving to the
 * active group, a space opening beside it, a face retiring to the list --
 * and each anchor that moved is drawn at its old spot with a translate and
 * eased to its new one. The translate exists only for the 300ms of the move
 * and is cleared at the end, so no face ever RESTS under a transform (the
 * blur rule in lib/avatarStack.ts). Anchors are matched by `data-flip-key`;
 * a new anchor has no old spot and simply appears. Off under reduced motion.
 *
 * Positions are layout positions (`offsetLeft`), never bounding rects: a rect
 * includes an in-flight translate, and a second reorder inside the 300ms
 * would then measure a half-moved face and jump. They are taken from the
 * strip's right end, which stays put; its left end moves with every face that
 * comes or goes there. A move that interrupts a slide starts from where the
 * face visibly is, by adding the translate it still carries.
 */
const FLIP_MS = 300;
function currentTranslateX(el: HTMLElement): number {
  const t = getComputedStyle(el).transform;
  if (!t || t === "none") return 0;
  try {
    return new DOMMatrixReadOnly(t).m41;
  } catch {
    return 0;
  }
}
function useFlipRow(rowRef: React.RefObject<HTMLElement>, deps: unknown[]) {
  const lastLeft = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const anchors = row.querySelectorAll<HTMLElement>("[data-flip-key]");
    const next = new Map<string, number>();
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    for (const el of anchors) {
      const key = el.dataset.flipKey!;
      const left = el.offsetLeft - ((el.offsetParent as HTMLElement | null)?.offsetWidth ?? 0);
      next.set(key, left);
      const before = lastLeft.current.get(key);
      if (reduce || before === undefined) continue;
      const dx = before + currentTranslateX(el) - left;
      if (Math.abs(dx) < 0.5) continue;
      el.style.transition = "none";
      el.style.transform = `translateX(${dx}px)`;
      requestAnimationFrame(() => {
        el.style.transition = `transform ${FLIP_MS}ms ease-out`;
        el.style.transform = "";
        const clear = () => {
          el.style.transition = "";
          el.removeEventListener("transitionend", clear);
        };
        el.addEventListener("transitionend", clear);
      });
    }
    lastLeft.current = next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/**
 * Overlapping agent avatars docked above the chat composer, one per chat in the
 * open chat's TEAM: the lead chat first (when the open chat was itself spawned),
 * then the helpers it spawned, newest first. Hovering an avatar shows the
 * house-style nub popup with the agent's name, the job it is doing, its status
 * and message count; clicking it opens that chat. Past MAX_VISIBLE the rest
 * fold into a "+N" button that lists them.
 *
 * The strip animates its height 0 <-> STRIP_H so it pushes the transcript up
 * when agents appear, and renders an empty (0-height) shell when there are none.
 */
export function AgentSlider({ sessionKey }: { sessionKey: string | null | undefined }) {
  // One hook for the strip, the sidebar's team view and the tree modal. Two
  // fetch paths is exactly how three surfaces drift about who is in a team.
  // Every helper, not the day's window: the stale ones are this strip's "+N"
  // list (see STRIP_HELPER_LIMIT).
  const { team } = useSessionTeam(sessionKey, { allHelpers: true, helperLimit: STRIP_HELPER_LIMIT });
  const agents = useAgentList();
  // On a phone, and in any Sidekick window (compact chat, side panel), the row
  // sits 5 px lower on the composer edge (operator rulings 2026-09-15); the
  // desktop overhang is unchanged.
  const isMobile = useIsMobile();
  const presentation = usePresentation();
  const inSidekick = Boolean(presentation.compact || presentation.sidebar || presentation.viewer);
  const rowBottom = -OVERHANG_PX - 4 - (isMobile || inSidekick ? 5 : 0);
  const hoverDelayMs = useFreshHoverDelay(300);
  // The organisation pop-up the map icon opens; the icon sits on the strip itself.
  const [treeOpen, setTreeOpen] = useState(false);
  // The "+N" list, closed by any tooltip opening on the strip so the two
  // never stack (operator, 2026-09-15).
  const [overflowOpen, setOverflowOpen] = useState(false);
  const closeOverflow = useCallback(() => setOverflowOpen(false), []);

  const members = useMemo(() => teamMembers(team), [team]);
  const byKey = useMemo(() => {
    const map = new Map<string, SessionGroupMemberRow>();
    for (const member of members) map.set(member.key, member);
    return map;
  }, [members]);

  const agentOf = useCallback(
    (id: string): AgentEntry =>
      agents.find((a) => a.id === id) ?? ({ id, isDefault: false } as AgentEntry),
    [agents],
  );
  const toStripMember = useCallback(
    (m: SessionGroupMemberRow, isParent: boolean): StripMember => {
      // ACP coding-harness children carry the harness id ("claude"/"codex")
      // as agentId with no embedded agent record behind it; show the product
      // name from the static harness map instead of the raw id. Keyed on the
      // session key, zero RPC.
      const harness = acpHarnessAgentLike(m.key);
      const agent = agentOf(m.agentId);
      const name = harness ? harness.name : agent.name || m.agentId;
      return { m, agent, name, isParent, ...summarise(m, isParent) };
    },
    [agentOf],
  );

  const activeKey = team?.current?.key;
  const active = activeKey ? byKey.get(activeKey) : undefined;
  const parentRow = active?.parentKey ? byKey.get(active.parentKey) : undefined;
  const parent = useMemo(
    () => (parentRow ? toStripMember(parentRow, true) : undefined),
    [parentRow, toStripMember],
  );

  // Children of the active session, newest first (leftmost). A missing startedAt
  // sorts to the oldest end.
  const children = useMemo(() => {
    if (!activeKey) return [] as StripMember[];
    return members
      .filter((m) => m.parentKey === activeKey)
      .slice()
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .map((m) => toStripMember(m, false));
  }, [members, activeKey, toStripMember]);

  const hasTeam = !!parent || children.length > 0;
  // A share chat's roster shows even with no team (private-repo/1p/plans/shared-documents/ D25).
  const shareMembers = useChatShares(sessionKey).members.length;
  const hasMembers = hasTeam || shareMembers > 0 || treeOpen;

  // The tidy clock: a face folds back once its five-minute window has
  // closed, and that moment arrives without any event, so the strip re-reads
  // the time every few seconds while a face is inside its window. Starts and
  // stops come through the team events and need no clock; a strip whose
  // members all settled long ago keeps no timer at all. One interval,
  // cleared when the last window closes, the strip empties, or it unmounts.
  const [now, setNow] = useState(() => Date.now());
  const clockNeeded =
    hasTeam && [parent, ...children].some((member) => member !== undefined && isRecentlyActive(member.m, now));
  useEffect(() => {
    if (!clockNeeded) return;
    const id = window.setInterval(() => setNow(Date.now()), TIDY_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [clockNeeded]);

  // Hold the order while the pointer or keyboard focus is on the row: an
  // agent starting or stopping would otherwise shuffle the faces under a
  // hand that is reaching for one. The arrangement catches up on leave. A
  // held arrangement is dropped if a member it shows has gone, or if it no
  // longer fits the strip.
  const [held, setHeld] = useState(false);
  const levels = hasTeamLevels(team);
  const { stripRef, drawnRef, room } = useFacesRoom(
    hasMembers ? [sessionKey, Boolean(parent), hasTeam, shareMembers, levels, treeOpen].join("|") : "",
  );
  const all = arrangeStrip(children, now);
  const fits = facesThatFit(all.spaced, room, (shown) => !levels && children.length > shown);
  const fresh = fits < all.visible.length ? arrangeStrip(children, now, fits) : all;
  const heldRef = useRef(fresh);
  const knownKeys = new Set(children.map((c) => c.m.key));
  const widthOf = (row: StripArrangement<StripMember>) => facesWidth(row.spaced, !levels && row.overflow.length > 0);
  const holdable =
    held &&
    widthOf(heldRef.current) <= room &&
    [...heldRef.current.visible, ...heldRef.current.overflow].every((c) => knownKeys.has(c.m.key));
  if (!holdable) heldRef.current = fresh;
  const { visible, overflow, spaced } = heldRef.current;
  drawnRef.current = widthOf(heldRef.current);
  const rowRef = useRef<HTMLDivElement>(null);
  useFlipRow(rowRef, [visible.map((c) => c.m.key).join("|"), spaced.join(","), overflow.length]);
  // An active child slides out to its own space; the rest overlap. The row is
  // reversed, so an item's right margin is the gap to the item drawn before
  // it (its right-hand neighbour): the first item has no neighbour there, and
  // an item beside an active one on either side takes the gap too, so the
  // active face is clear on both sides.
  const rowClassAt = (i: number, self: boolean): string | undefined => {
    if (i === 0) return undefined;
    return self || spaced[i - 1] ? SPACED.className : OVERLAP.className;
  };

  const openSession = useOpenChat();

  return (
    // `relative` with NO z-index: the container must not form a stacking
    // context, or the avatars' own layers (see AVATAR_BUTTON_CLASS) could never
    // rise above the composer root's z-30. No overflow clipping: the row is
    // drawn past the strip's bottom edge on purpose.
    <div className="relative" style={{ height: STRIP_H }} aria-hidden={!hasMembers}>
      {hasMembers && (
        // disableHoverableContent: the popup is read-only, and Radix's hoverable
        // grace area is provider-wide -- a 240px popup over a 32px avatar puts
        // the neighbouring avatars inside the previous tooltip's transit polygon,
        // so their own hover was refused until the pointer left the row.
        <TooltipProvider delayDuration={hoverDelayMs} disableHoverableContent>
          <div
            // Keyed by the chat: the strip re-enters on every chat change,
            // not only when it first mounts, so the blur-in runs on each
            // click (operator, 2026-09-16: "only happens sometimes").
            key={sessionKey ?? "none"}
            ref={stripRef}
            role="group"
            aria-label="Agents in this chat"
            data-agent-strip-visible="true"
            // Fades in from a blur when it appears (operator, 2026-09-16), the
            // way the helpers map pops: the strip mounts only once a chat has
            // members, so the animation runs on each appearance and never on
            // a reorder, which useFlipRow animates on its own.
            // Right-aligned and mirrored: the parent chat sits at the outer
            // (right) edge, the newest child beside it, older ones running
            // leftwards and the "+N" overflow at the far left. DOM order stays
            // parent, newest..oldest; flex-row-reverse does the mirroring.
            // right-6 clears the standalone composer's 40px pill corner so the
            // avatars sit on the straight part of the border.
            // The row is the strip's own space: a rounded box that hugs the
            // faces, painted with nothing so it is invisible (operator,
            // 2026-09-14: the container must not be visible). z-40 lifts the
            // row, and the faces in it, above the composer root's z-30; the
            // faces' own hover lift (z-50) still orders them among
            // themselves inside it.
            className="agent-strip-appear absolute right-6 z-40 flex flex-row-reverse items-center rounded-full px-1.5"
            style={{ height: AVATAR_PX + 8, bottom: rowBottom, animationDelay: `${STRIP_APPEAR_DELAY_MS}ms` }}
          >
            {parent && (
              // No separator glyph: the parent's size and its popup pill already
              // say which one it is. The children row keeps an mr-3 gap from
              // it, with room for the lifted avatar's 4px scale overflow.
              <MemberAvatar member={parent} lifted now={now} appearIndex={0} onOpen={openSession} onTooltipOpen={closeOverflow} />
            )}
            <div
              ref={rowRef}
              className={`flex flex-row-reverse items-center ${parent ? "mr-3" : ""}`}
              onMouseEnter={() => setHeld(true)}
              onMouseLeave={() => setHeld(false)}
              onFocus={() => setHeld(true)}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false);
              }}
            >
              {visible.map((member, i) => (
                <MemberAvatar key={member.m.key} member={member} rowClass={rowClassAt(i, spaced[i])} now={now} appearIndex={i + 1} onOpen={openSession} onTooltipOpen={closeOverflow} />
              ))}
              {overflow.length > 0 && !levels && (
                <OverflowAvatars
                  members={overflow}
                  rowClass={rowClassAt(visible.length, false)}
                  now={now}
                  onOpen={openSession}
                  open={overflowOpen}
                  onOpenChange={setOverflowOpen}
                />
              )}
              {/* Last in DOM order, so the far left of the mirrored row: replaces
                  the "+N" fold on multi-level teams with the live working count. */}
              <ShowHelpersButton
                team={team}
                popup={sessionKey ? { open: treeOpen, onOpenChange: setTreeOpen, sessionKey } : undefined}
                onTooltipOpen={closeOverflow}
                className={rowClassAt(visible.length + (overflow.length > 0 && !levels ? 1 : 0), true)}
              />
            </div>
            {/* Share members, last in DOM order: the far left of the mirrored row, in their own space. */}
            {sessionKey ? (
              <RosterFaces sessionKey={sessionKey} className={hasTeam ? "mr-3" : undefined} onTooltipOpen={closeOverflow} />
            ) : null}
          </div>
        </TooltipProvider>
      )}
    </div>
  );
}
