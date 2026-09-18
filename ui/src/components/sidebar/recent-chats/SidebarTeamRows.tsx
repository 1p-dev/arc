import { ChevronUp } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import type { SessionTeam, SessionTeamRow } from "@/hooks/useSessionTeam";
import type { AgentEntry } from "@/monitors/agents";

/**
 * The team of the selected chat, slid open in place around a row.
 *
 * Anchored on the selected chat's own row: lead chain above (up triangles),
 * helper chats below (the agent's avatar is the mark). The leads always show, however long the
 * chain; the helpers show those active in the last 24 hours and then a "More
 * helpers" row for the rest, which the gateway counts in SQL rather than
 * returning.
 *
 * Anchored on the ROOT's row while a helper is selected (`rootTeam` given):
 * the root's helper list stays open under the root, as it was when the root
 * was selected, the selected helper is highlighted in it, and the list is
 * expanded along the path to the selection: a deeper selection shows its own
 * chain under the level-one helper it hangs off, its own LEVEL around it, and
 * its own helpers under itself (operator, 2026-09-16: "the row of the sub
 * helper selected and the parent chat too, so it stays visible"). The level is
 * every helper under the selection's lead, so selecting one of them leaves its
 * siblings exactly where they were (operator, 2026-09-18: "when i click a
 * child of a parent item, all the other children disappear - they should
 * remain"). The root's children come from the root's team, the level from the
 * lead's own team, the path and the selection's helpers from the selection's:
 * three `session_team.get` answers, all cached and event-refreshed, no tree
 * request. At level one the lead IS the root, so the root's team answers for
 * both and nothing more is read.
 *
 * Same rows, same words and same data as the chat-input strip and the tree
 * modal, because all three read one hook.
 */

/** Session key (colon-delimited) to chat route path (slash-delimited). */
function keyToPath(key: string): string {
  return `/chat/${key.replaceAll(":", "/")}`;
}

function teamRowTitle(row: SessionTeamRow): string {
  return row.displayName?.trim() || row.label?.trim() || row.key.split(":").slice(-1)[0] || row.key;
}

function TeamRow({
  row,
  direction,
  agents,
  current = false,
  onOpen,
  onNavigate,
}: {
  row: SessionTeamRow;
  direction: "lead" | "helper";
  /** The agent list, so the avatar is the agent's real one (an uploaded
   *  identity avatar is only known from the list, not from the id). */
  agents?: readonly AgentEntry[];
  /** The open chat: highlighted like the list's active row. */
  current?: boolean;
  /** Opens the chat the way a list row does (the sidebar's openSession):
   *  pending feedback, early transcript open, paint first. Without it the
   *  row falls back to a plain route change. */
  onOpen?: (sessionKey: string, target: HTMLElement) => void;
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const agent = agents?.find((candidate) => candidate.id === row.agentId) ?? { id: row.agentId };
  const description = row.description?.trim() || undefined;
  return (
    <button
      type="button"
      data-testid={`team-row-${direction}`}
      data-team-row-current={current ? "true" : undefined}
      // A navigation row like the list's own, so the sidebar's open path can
      // paint it selected at once and un-paint the row it replaces.
      data-sidebar-navigation-row
      data-sidebar-navigation-current={current ? "true" : undefined}
      aria-current={current ? "page" : undefined}
      // Before focus leaves the composer for this button: the list rows do
      // the same, and it is what keeps the composer's focus halo painted
      // through the swap instead of dropping and coming back.
      onPointerDown={(event) => preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument)}
      onClick={(event) => {
        if (onOpen) {
          onOpen(row.key, event.currentTarget);
          return;
        }
        navigate(keyToPath(row.key));
        onNavigate?.();
      }}
      className={cn(
        "flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-[12px] transition-colors",
        current
          ? "bg-sidebar-primary text-sidebar-primary-foreground"
          : "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
      )}
      // Indent by level so a three-deep team reads as a shape rather than a list.
      style={{ paddingLeft: `${8 + Math.min(row.depth, 4) * 8}px` }}
    >
      {direction === "lead" ? (
        <ChevronUp className={cn("h-3 w-3 shrink-0", current ? "opacity-90" : "opacity-60")} aria-hidden="true" />
      ) : null}
      <img
        src={getAgentAvatarUrl(agent)}
        onError={handleAvatarError(agent)}
        alt=""
        className="h-4 w-4 shrink-0 rounded-full object-cover"
        draggable={false}
      />
      {/* The chat's name leads; what the spawner said it is for sits under it,
          on one line, and only when there is something to say. */}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{teamRowTitle(row)}</span>
        {description ? (
          // Dimmed through the colour, not `opacity`: an element with opacity
          // below 1 is drawn through an offscreen group, and text in one loses
          // ClearType on Windows. color-mix keeps following the row's colour.
          <span
            className={cn(
              "block truncate text-[11px] leading-4",
              current
                ? "[color:color-mix(in_srgb,currentColor_80%,transparent)]"
                : "[color:color-mix(in_srgb,currentColor_70%,transparent)]",
            )}
          >
            {description}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function MoreHelpers({ count, onClick }: { count: number; onClick?: () => void }) {
  if (count <= 0) return null;
  return (
    <button
      type="button"
      data-testid="sidebar-team-more-helpers"
      onClick={onClick}
      className="py-1 pl-4 pr-2 text-left text-[12px] text-muted-foreground transition-colors hover:text-foreground"
    >
      {`More helpers (${count})`}
    </button>
  );
}

/**
 * The selected chat's own level: every helper under its lead, the selection
 * among them. Empty for a selection the root's own list already holds (a
 * level-one helper), and empty until the lead's team is in hand, which leaves
 * the path standing alone as it did before.
 *
 * The team offered must be the lead's own: while the answer for a new lead is
 * in flight the hook still holds the last one, and another family's helpers
 * under this lead would be worse than none.
 */
function selectionLevel(
  team: SessionTeam,
  leadTeam: SessionTeam | null,
  wanted: string,
): SessionTeamRow[] {
  const current = team.current;
  const lead = team.leads[team.leads.length - 1];
  if (!current || !lead || team.leads.length < 2 || !leadTeam) return [];
  if (leadTeam.current?.key.toLowerCase() !== lead.key.toLowerCase()) return [];
  const helpers = leadTeam.helpers.active;
  // A selection that has gone quiet is not in its lead's active window; it
  // still belongs on its own level, at the end of it.
  return helpers.some((row) => row.key.toLowerCase() === wanted) ? helpers : [...helpers, current];
}

/**
 * The rows under the root while a helper is selected: the root's active
 * helpers with the path to the selection expanded, in list order. Exported
 * for the test; the row keys and which one is current are what matter.
 */
export function rootAnchoredRows(
  team: SessionTeam,
  rootTeam: SessionTeam | null,
  currentKey: string,
  leadTeam?: SessionTeam | null,
): { rows: Array<{ row: SessionTeamRow; current: boolean }>; moreCount: number } {
  const wanted = currentKey.toLowerCase();
  const isCurrent = (row: SessionTeamRow) => row.key.toLowerCase() === wanted;
  // The path below the root: the leads between root and selection, then the
  // selection itself. `leads` is root first, so drop the root.
  const path: SessionTeamRow[] = [...team.leads.slice(1), ...(team.current ? [team.current] : [])];
  const pathTop = path[0];
  const below = path.slice(1);
  const own = team.helpers.active;
  const siblings = rootTeam?.helpers.active ?? [];
  const level = selectionLevel(team, leadTeam ?? null, wanted);
  const rows: Array<{ row: SessionTeamRow; current: boolean }> = [];
  let moreCount = rootTeam?.helpers.moreCount ?? 0;
  let placed = false;
  const expand = () => {
    if (level.length === 0) {
      for (const row of below) rows.push({ row, current: isCurrent(row) });
      for (const row of own) rows.push({ row, current: false });
      return;
    }
    // The chain down to the selection's lead -- `below` ends with the
    // selection, which the level places itself -- then the whole level, with
    // the selection's own helpers under the selection.
    for (const row of below.slice(0, -1)) rows.push({ row, current: isCurrent(row) });
    for (const row of level) {
      rows.push({ row, current: isCurrent(row) });
      if (!isCurrent(row)) continue;
      for (const child of own) rows.push({ row: child, current: false });
    }
  };
  for (const row of siblings) {
    rows.push({ row, current: isCurrent(row) });
    if (pathTop && row.key === pathTop.key) {
      placed = true;
      expand();
    }
  }
  if (pathTop && !placed) {
    // The path's first step is not in the root's active list: it went quiet
    // more than a day ago and is one of the "more". Show it anyway, after
    // the active ones, and take it out of the count.
    rows.push({ row: pathTop, current: isCurrent(pathTop) });
    expand();
    moreCount = Math.max(0, moreCount - 1);
  }
  return { rows, moreCount };
}

export function SidebarTeamRows({
  team,
  rootTeam,
  leadTeam,
  currentKey,
  position,
  agents,
  onShowAllHelpers,
  onOpen,
  onNavigate,
}: {
  team: SessionTeam | null;
  /** The root's team, given when these rows hang off the root's row while a
   *  helper is selected. Null while it loads: the path still shows. */
  rootTeam?: SessionTeam | null;
  /** The selection's immediate lead's team, when that lead is not the root:
   *  its helper list is the selection's own level. Null while it loads. */
  leadTeam?: SessionTeam | null;
  /** The selected chat's key (any case), highlighted when it appears here. */
  currentKey?: string;
  /** "above" renders the lead chain, "below" the helpers. */
  position: "above" | "below";
  /** The agent list, for the rows' real avatars. */
  agents?: readonly AgentEntry[];
  onShowAllHelpers?: () => void;
  /** The sidebar's own chat opener; see TeamRow. */
  onOpen?: (sessionKey: string, target: HTMLElement) => void;
  onNavigate?: () => void;
}) {
  if (!team) return null;

  const anchoredOnRoot = rootTeam !== undefined && !!currentKey && team.leads.length > 0;
  if (anchoredOnRoot) {
    // The root has nothing above it, and everything below it is one list.
    if (position === "above") return null;
    const { rows, moreCount } = rootAnchoredRows(team, rootTeam ?? null, currentKey, leadTeam ?? null);
    if (rows.length === 0 && moreCount === 0) return null;
    return (
      <div className="flex flex-col" data-testid="sidebar-team-helpers">
        {rows.map(({ row, current }) => (
          <TeamRow key={row.key} row={row} direction="helper" agents={agents} current={current} onOpen={onOpen} onNavigate={onNavigate} />
        ))}
        <MoreHelpers count={moreCount} onClick={onShowAllHelpers} />
      </div>
    );
  }

  if (position === "above") {
    if (team.leads.length === 0) return null;
    return (
      <div className="flex flex-col" data-testid="sidebar-team-leads">
        {team.leads.map((row) => (
          <TeamRow key={row.key} row={row} direction="lead" agents={agents} onOpen={onOpen} onNavigate={onNavigate} />
        ))}
      </div>
    );
  }

  if (team.helpers.active.length === 0 && team.helpers.moreCount === 0) return null;
  return (
    <div className="flex flex-col" data-testid="sidebar-team-helpers">
      {team.helpers.active.map((row) => (
        <TeamRow key={row.key} row={row} direction="helper" agents={agents} onOpen={onOpen} onNavigate={onNavigate} />
      ))}
      <MoreHelpers count={team.helpers.moreCount} onClick={onShowAllHelpers} />
    </div>
  );
}
