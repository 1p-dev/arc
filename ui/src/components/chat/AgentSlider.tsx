import { useCallback, useId, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  useAgentList,
  useSessionGroup,
  type SessionGroupMemberRow,
} from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { acpCardSubtitle, acpHarnessAgentLike } from "@/lib/acp-harness";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { avatarPopClass } from "@/lib/avatarPop";
import { cn } from "@/lib/utils";
import {
  AVATAR_STACK_ACTIVE_CLASS,
  AVATAR_STACK_BUTTON_CLASS,
  AVATAR_STACK_LIFTED_CLASS,
  AVATAR_STACK_ROW_CLASS,
} from "@/lib/avatarStack";
import { useFreshHoverDelay } from "@/components/ui/fresh-hover-intent";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/** Avatar diameter (px). */
const AVATAR_PX = 32;
/** How far (px) the avatars hang below the strip, over the composer's top
 *  edge, so they read as attached to the input. Just under a quarter of the avatar:
 *  the operator judged a half-and-half straddle too low and tuned it by eye. */
const OVERHANG_PX = 7;
/** In-flow strip height (px): the part of the avatar above the composer plus
 *  breathing room. The container animates 0 <-> this so the transcript is
 *  pushed up when agents appear. */
const STRIP_H = AVATAR_PX - OVERHANG_PX + 4;
/** Avatars shown before the rest collapse into a "+N" overflow button. */
const MAX_VISIBLE = 6;

/** Session key (colon-delimited) -> chat route path (slash-delimited). */
function keyToPath(key: string): string {
  return `/chat/${key.replaceAll(":", "/")}`;
}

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

/** What one avatar stands for: the member row plus its resolved display facts. */
interface StripMember {
  m: SessionGroupMemberRow;
  agent: AgentEntry;
  name: string;
  /** The parent chat (the active session was spawned from it). */
  isParent: boolean;
  /** Short line under the name: the spawn label, or the ACP subtitle. */
  summary?: string;
  /** The fuller task text, when it says more than the summary. */
  task?: string;
}

function summarise(m: SessionGroupMemberRow, isParent: boolean): Pick<StripMember, "summary" | "task"> {
  if (isParent) return { summary: "This chat was started from there." };
  const summary = acpCardSubtitle(m) || m.label?.trim() || undefined;
  const task = m.task?.trim() || undefined;
  return { summary: summary ?? task, task: task && task !== summary ? task : undefined };
}

/**
 * The popup body shared by the hover tooltip and the overflow list: name, the
 * job it is doing, then status and message count.
 */
function MemberDetail({ member }: { member: StripMember }) {
  const { m, agent, name, isParent, summary, task } = member;
  const status = memberStatusLabel(m.status);
  const count = memberMessageCount(m);
  const meta = [
    status,
    count !== undefined ? `${count} message${count === 1 ? "" : "s"}` : undefined,
  ].filter(Boolean);
  return (
    <div className="flex w-60 max-w-[calc(100vw-2rem)] items-start gap-3 py-1 text-left">
      <img
        src={getAgentAvatarUrl(agent)}
        onError={handleAvatarError(agent)}
        alt=""
        className="h-8 w-8 shrink-0 rounded-full object-cover"
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-semibold leading-5 text-popover-foreground">{name}</span>
          {isParent && (
            <span className="shrink-0 rounded-full border border-blue-400/30 bg-blue-400/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase leading-none tracking-wide text-blue-600 dark:text-blue-400">
              Parent chat
            </span>
          )}
        </div>
        {summary && (
          <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{summary}</div>
        )}
        {task && (
          <div className="mt-1 line-clamp-4 text-xs leading-4 text-muted-foreground">{task}</div>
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
 * The house avatar-stack chrome (`lib/avatarStack.ts`, shared with the Easy
 * Rider panel's header) plus this surface's own stacking. Each avatar carries
 * its own layer because the strip container deliberately forms no stacking
 * context: at rest z-40 sits above the composer root (z-30) and the phone's
 * ribbon band (z-0); hovered, focused or open it goes to z-50 so it rises
 * above its overlapping neighbours, grows and casts a shadow.
 */
const AVATAR_BUTTON_CLASS =
  `${AVATAR_STACK_BUTTON_CLASS} z-40 hover:z-50 focus-visible:z-50 data-[state=open]:z-50`;
/** The lifted state held permanently: the parent chat's avatar always shows
 *  at full size with the shadow so the chat you came from stays prominent. */
const AVATAR_LIFTED_CLASS = `z-50 ${AVATAR_STACK_LIFTED_CLASS}`;

/**
 * The working-agent ring: a half-circumference arc in the job colour that
 * fades at both ends, spun by its wrapper (`.avatar-activity-ring`). An SVG
 * stroke rather than a CSS box, because a rotating composited box that needs
 * clipping to be round lost its rounding on the operator's GPU and read as a
 * square orbiting the face. Why it is not the jobs card's `automation-glow`
 * is in index.css beside the class.
 */
function AvatarActivityRing() {
  // Every ring carries its own gradient id: duplicate ids across a row would
  // all resolve to the first ring's definition, which may unmount first.
  const gradientId = useId();
  const r = 22;
  const half = Math.PI * r;
  return (
    <span aria-hidden className="avatar-activity-ring">
      <svg viewBox="0 0 46 46">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopOpacity="0" />
            <stop offset="0.5" stopOpacity="1" />
            <stop offset="1" stopOpacity="0" />
          </linearGradient>
        </defs>
        {/* Upper half of the circle: the dash starts at the left (rotated
            -180deg from the 3 o'clock start) and runs half way round. */}
        <circle
          cx="23"
          cy="23"
          r={r}
          stroke={`url(#${gradientId})`}
          strokeDasharray={`${half} ${half}`}
          transform="rotate(-180 23 23)"
        />
      </svg>
    </span>
  );
}

/**
 * One avatar in the strip. Module-scope (NOT inline) so it stays a stable
 * component type across the strip's live re-renders -- an inline component
 * would remount the DOM each render and swallow clicks.
 */
function MemberAvatar({
  member,
  lifted,
  onOpen,
}: {
  member: StripMember;
  /** Hold the hover lift permanently (the parent chat). */
  lifted?: boolean;
  onOpen: (key: string) => void;
}) {
  const { m, agent, name } = member;
  const running = m.status === "running";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={() => onOpen(m.key)}
          // cn(), not string concatenation: the lifted class must REPLACE the
          // base's resting scale-[0.8], and only tailwind-merge drops the loser.
          className={cn(AVATAR_BUTTON_CLASS, lifted && AVATAR_LIFTED_CLASS, running && AVATAR_STACK_ACTIVE_CLASS)}
        >
          <img
            src={getAgentAvatarUrl(agent)}
            onError={handleAvatarError(agent)}
            alt={name}
            className={`h-full w-full rounded-full object-cover ${avatarPopClass(m.startedAt)}`}
          />
          {/* The rotating ring is the visible cue; the text is the non-visual one. */}
          {running && (
            <>
              <AvatarActivityRing />
              <span className="sr-only">, working</span>
            </>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" arrow className="p-3">
        <MemberDetail member={member} />
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The "+N" button past MAX_VISIBLE. A click opens a nub popover listing the
 * hidden members as rows; a row opens that chat.
 */
function OverflowAvatars({ members, onOpen }: { members: StripMember[]; onOpen: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          // text-xs, not the tertiary 10px: the button renders at 0.8 scale
          // at rest, which brings it back to about 10px on screen.
          className={`${AVATAR_BUTTON_CLASS} text-xs font-semibold text-muted-foreground`}
          aria-label={`${members.length} more agent${members.length === 1 ? "" : "s"}`}
        >
          +{members.length}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" arrow className="w-auto p-1.5">
        <ul className="max-h-72 overflow-y-auto">
          {members.map((member) => (
            <li key={member.m.key}>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpen(member.m.key);
                }}
                className="w-full rounded-lg px-1.5 hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
              >
                <MemberDetail member={member} />
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Overlapping agent avatars docked above the chat composer, one per session in
 * the active session's group: the parent chat first (when the active session
 * was itself spawned), then the spawned children newest first. Hovering an
 * avatar shows the house-style nub popup with the agent's name, the job it is
 * doing, its status and message count; clicking it opens that chat. Past
 * MAX_VISIBLE the rest fold into a "+N" button that lists them.
 *
 * The strip animates its height 0 <-> STRIP_H so it pushes the transcript up
 * when agents appear, and renders an empty (0-height) shell when there are none.
 */
export function AgentSlider({ sessionKey }: { sessionKey: string | null | undefined }) {
  const group = useSessionGroup(sessionKey);
  const agents = useAgentList();
  const navigate = useNavigate();
  const hoverDelayMs = useFreshHoverDelay(300);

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
  const toStripMember = useCallback(
    (m: SessionGroupMemberRow, isParent: boolean): StripMember => {
      // ACP coding-harness children carry the harness id ("claude"/"codex")
      // as agentId with no embedded agent record behind it; show the product
      // name from the static harness map instead of the raw id. Keyed on the
      // session key, zero RPC.
      const harness = acpHarnessAgentLike(m.key);
      const agent = agentOf(m.agentId);
      const name = harness ? harness.name : agent.identity?.name || agent.name || m.agentId;
      return { m, agent, name, isParent, ...summarise(m, isParent) };
    },
    [agentOf],
  );

  const activeKey = group?.activeKey;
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
    return (group?.members ?? [])
      .filter((m) => m.parentKey === activeKey)
      .slice()
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .map((m) => toStripMember(m, false));
  }, [group, activeKey, toStripMember]);

  const visible = children.slice(0, MAX_VISIBLE);
  const overflow = children.slice(MAX_VISIBLE);
  const hasMembers = !!parent || children.length > 0;

  const openSession = useCallback((key: string) => navigate(keyToPath(key)), [navigate]);

  return (
    // `relative` with NO z-index: the container must not form a stacking
    // context, or the avatars' own layers (see AVATAR_BUTTON_CLASS) could never
    // rise above the composer root's z-30. No overflow clipping: the row is
    // drawn past the strip's bottom edge on purpose.
    <div
      className="relative transition-[height] duration-300 ease-out motion-reduce:transition-none"
      style={{ height: hasMembers ? STRIP_H : 0 }}
      aria-hidden={!hasMembers}
    >
      {hasMembers && (
        // disableHoverableContent: the popup is read-only, and Radix's hoverable
        // grace area is provider-wide -- a 240px popup over a 32px avatar puts
        // the neighbouring avatars inside the previous tooltip's transit polygon,
        // so their own hover was refused until the pointer left the row.
        <TooltipProvider delayDuration={hoverDelayMs} disableHoverableContent>
          <div
            role="group"
            aria-label="Agents in this chat"
            // Right-aligned and mirrored: the parent chat sits at the outer
            // (right) edge, the newest child beside it, older ones running
            // leftwards and the "+N" overflow at the far left. DOM order stays
            // parent, newest..oldest; flex-row-reverse does the mirroring.
            // right-6 clears the standalone composer's 40px pill corner so the
            // avatars sit on the straight part of the border.
            className="absolute right-6 flex flex-row-reverse items-center"
            style={{ height: AVATAR_PX, bottom: -OVERHANG_PX }}
          >
            {parent && (
              // No separator glyph: the parent's size and its popup pill already
              // say which one it is. The children row keeps an mr-3 gap from
              // it, with room for the lifted avatar's 4px scale overflow.
              <MemberAvatar member={parent} lifted onOpen={openSession} />
            )}
            <div className={`flex flex-row-reverse items-center ${AVATAR_STACK_ROW_CLASS} space-x-reverse ${parent ? "mr-3" : ""}`}>
              {visible.map((member) => (
                <MemberAvatar key={member.m.key} member={member} onOpen={openSession} />
              ))}
              {overflow.length > 0 && <OverflowAvatars members={overflow} onOpen={openSession} />}
            </div>
          </div>
        </TooltipProvider>
      )}
    </div>
  );
}
