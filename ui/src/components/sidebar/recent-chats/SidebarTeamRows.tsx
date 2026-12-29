import { useNavigate } from "react-router-dom";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import type { SessionTeam, SessionTeamRow } from "@/hooks/useSessionTeam";
import type { AgentEntry } from "@/monitors/agents";
import { HarnessBadge } from "./row-parts";

/**
 * The team of the selected chat, slid open in place under a row.
 *
 * Anchored on the selected chat's own row (a root, or a helper with a row of
 * its own whose root is not in the list): the chat that opened it on an
 * "Opened by" line under the row, then its helper chats (the agent's avatar
 * is the mark). Nothing is drawn above the row any more. The parent chain
 * used to sit there, indented by depth with an up-chevron, and under a pinned
 * helper it landed between two unrelated pins, where it read as the previous
 * pin's child (operator, 2026-10-13). Below the row, labelled, the parent can
 * only belong to the row it is under. Only the immediate parent is named;
 * its own row leads further up. The helpers show the four most recent chats by
 * default (active or older) and then a "More helpers (N)" row for the rest,
 * counting active helpers beyond four as well as older ones; clicking it
 * reveals the whole list in place.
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

/**
 * Helpers shown under a chat in the sidebar before "More helpers (N)" folds
 * the rest away. Shared by the sidebar's team query and this renderer's own
 * cap so the two cannot disagree.
 */
export const SIDEBAR_DEFAULT_HELPER_LIMIT = 4;

function capHelpers(
  rows: SessionTeamRow[],
  revealed: boolean,
): { visible: SessionTeamRow[]; overflow: number } {
  if (revealed || rows.length <= SIDEBAR_DEFAULT_HELPER_LIMIT) {
    return { visible: rows, overflow: 0 };
  }
  return {
    visible: rows.slice(0, SIDEBAR_DEFAULT_HELPER_LIMIT),
    overflow: rows.length - SIDEBAR_DEFAULT_HELPER_LIMIT,
  };
}

/** Session key (colon-delimited) to chat route path (slash-delimited). */
function keyToPath(key: string): string {
  return `/chat/${key.replaceAll(":", "/")}`;
}

function teamRowTitle(row: SessionTeamRow): string {
  return row.displayName?.trim() || row.label?.trim() || row.key.split(":").slice(-1)[0] || row.key;
}

/**
 * Horizontal geometry of indented helper rows under a two-line lead row:
 * the lead row has `pl-[9px]`, a 40px round picture (centre at 29px) and a
 * 10px gap, so its title begins at 59px. A helper button keeps 8px left
 * padding (`px-2`), so a 51px left margin aligns its 16px picture with the
 * lead's title while leaving 22px between the vertical dotted guide (2px
 * strip at 28..30px, centred at 29px) and a hovered or selected pill.
 * Depth 2 steps another 22px (16px picture + 6px gap) to align under its
 * parent helper's title; depths 3 and 4 step 12px each (capped at depth 4)
 * so deeper trees stay readable on narrow phone drawers.
 */
const HELPER_INDENT_BASE_PX = 51;
const HELPER_GUIDE_LEFT_PX = 28;

function helperRowMarginLeft(relativeDepth: number, indentOffset = 0): number {
  const level = Math.max(1, Math.min(relativeDepth, 4));
  if (level === 1) return indentOffset + HELPER_INDENT_BASE_PX;
  return indentOffset + HELPER_INDENT_BASE_PX + 22 + (level - 2) * 12;
}

function HelperVerticalGuide({ indentOffset = 0 }: { indentOffset?: number }) {
  return (
    <span
      aria-hidden="true"
      data-testid="sidebar-team-guide"
      className="pointer-events-none absolute bottom-1.5 top-1 w-0.5"
      style={{
        left: `${indentOffset + HELPER_GUIDE_LEFT_PX}px`,
        backgroundImage:
          "radial-gradient(circle, color-mix(in srgb, hsl(var(--muted-foreground)) 36%, hsl(var(--sidebar-background))) 0.85px, transparent 0.85px)",
        backgroundSize: "2px 5px",
        backgroundPosition: "center top",
        backgroundRepeat: "repeat-y",
      }}
    />
  );
}

function TeamRow({
  row,
  direction,
  depth = row.depth,
  agents,
  current = false,
  oneLine = false,
  indentOffset = 0,
  onOpen,
  onNavigate,
}: {
  row: SessionTeamRow;
  /** "opener" is the open chat's parent on its "Opened by" line; "helper"
   *  is any chat below a lead. */
  direction: "opener" | "helper";
  /** The level the row is indented to. In two-line lists this is the depth
   *  relative to the anchor row (1 for direct helpers and the opener); in
   *  Sidekick's one-line panel it keeps the row's own depth. */
  depth?: number;
  /** The agent list, so the avatar is the agent's real one (an uploaded
   *  identity avatar is only known from the list, not from the id). */
  agents?: readonly AgentEntry[];
  /** The open chat: highlighted like the list's active row. */
  current?: boolean;
  /** Sidekick's one-line panel has no 40px lead picture and keeps its compact indent. */
  oneLine?: boolean;
  /** Extra left padding carried by a lead chat filed inside a folder. */
  indentOffset?: number;
  /** Opens the chat the way a list row does (the sidebar's openSession):
   *  pending feedback, early transcript open, paint first. Without it the
   *  row falls back to a plain route change. */
  onOpen?: (sessionKey: string, target: HTMLElement) => void;
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const agent = agents?.find((candidate) => candidate.id === row.agentId) ?? { id: row.agentId };
  const opener = direction === "opener";
  const name = teamRowTitle(row);
  // The opener is one line: the label takes the room a description would.
  const description = opener ? undefined : row.description?.trim() || undefined;
  // A coding-harness chat is named by its harness, as on its list row.
  const harnessId = row.acp?.agent;
  const marginLeft = oneLine ? 0 : helperRowMarginLeft(depth, indentOffset);
  return (
    <button
      type="button"
      data-testid={`team-row-${direction}`}
      // The label and the name are cut short in a narrow sidebar; the whole
      // line shows on hover.
      title={opener ? `Opened by ${name}` : undefined}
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
        "flex items-center gap-1.5 rounded-md py-1 text-left text-[12px] transition-colors",
        oneLine ? "w-full pr-2" : "px-2",
        current
          ? "bg-sidebar-primary text-sidebar-primary-foreground"
          : "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
      )}
      // Indent by level so a three-deep team reads as a shape rather than a list.
      style={
        oneLine
          ? { paddingLeft: `${indentOffset + 8 + Math.min(depth, 4) * 8}px` }
          : { marginLeft: `${marginLeft}px`, width: `calc(100% - ${marginLeft}px)` }
      }
    >
      {opener ? (
        // The muted label; the parent's name after it is the link's text.
        // Dimmed through the colour, as the description is (ClearType).
        <>
          <span
            data-team-row-label
            className="shrink-0 [color:color-mix(in_srgb,currentColor_70%,transparent)]"
          >
            Opened by
          </span>
          {/* The words' space for the accessible name; the flex row drops it from the layout. */}
          {" "}
        </>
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
        <span className="block truncate">{name}</span>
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
      {row.status === "paused" ? (
        <span
          data-testid="team-row-paused"
          className={cn(
            "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none [corner-shape:round]",
            current
              ? "bg-sidebar-primary-foreground/15 text-sidebar-primary-foreground"
              : "bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]",
          )}
        >
          {row.pauseReason ? `paused: ${row.pauseReason}` : "paused"}
        </span>
      ) : null}
      {harnessId ? <HarnessBadge name={acpHarnessDisplayName(harnessId)} active={current} /> : null}
    </button>
  );
}

function MoreHelpers({
  count,
  oneLine = false,
  indentOffset = 0,
  onClick,
}: {
  count: number;
  oneLine?: boolean;
  indentOffset?: number;
  onClick?: () => void;
}) {
  if (count <= 0) return null;
  if (oneLine) {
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
  return (
    <button
      type="button"
      data-testid="sidebar-team-more-helpers"
      onClick={onClick}
      className="self-start rounded-md px-2 py-1 text-left text-[12px] text-muted-foreground transition-colors hover:text-foreground"
      style={{ marginLeft: `${indentOffset + HELPER_INDENT_BASE_PX}px` }}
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
  helpersRevealed = false,
): SessionTeamRow[] {
  const current = team.current;
  const lead = team.leads[team.leads.length - 1];
  if (!current || !lead || team.leads.length < 2 || !leadTeam) return [];
  if (leadTeam.current?.key.toLowerCase() !== lead.key.toLowerCase()) return [];
  const { visible: helpers } = capHelpers(leadTeam.helpers.active, helpersRevealed);
  // A selection outside the visible top helpers still belongs on its own
  // level, at the end of it.
  return helpers.some((row) => row.key.toLowerCase() === wanted) ? helpers : [...helpers, current];
}

/**
 * The rows under the root while a helper is selected: the root's visible
 * helpers (at most SIDEBAR_DEFAULT_HELPER_LIMIT until revealed) with the path
 * to the selection expanded, in list order. Exported for the test; the row
 * keys and which one is current are what matter.
 */
export function rootAnchoredRows(
  team: SessionTeam,
  rootTeam: SessionTeam | null,
  currentKey: string,
  leadTeam?: SessionTeam | null,
  helpersRevealed = false,
): { rows: Array<{ row: SessionTeamRow; current: boolean }>; moreCount: number } {
  const wanted = currentKey.toLowerCase();
  const isCurrent = (row: SessionTeamRow) => row.key.toLowerCase() === wanted;
  // The path below the root: the leads between root and selection, then the
  // selection itself. `leads` is root first, so drop the root.
  const path: SessionTeamRow[] = [...team.leads.slice(1), ...(team.current ? [team.current] : [])];
  const pathTop = path[0];
  const below = path.slice(1);
  const { visible: own } = capHelpers(team.helpers.active, helpersRevealed);
  const { visible: siblings, overflow: hiddenSiblings } = capHelpers(
    rootTeam?.helpers.active ?? [],
    helpersRevealed,
  );
  const level = selectionLevel(team, leadTeam ?? null, wanted, helpersRevealed);
  const rows: Array<{ row: SessionTeamRow; current: boolean }> = [];
  let moreCount = (rootTeam?.helpers.moreCount ?? 0) + hiddenSiblings;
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
    if (pathTop && row.key.toLowerCase() === pathTop.key.toLowerCase()) {
      placed = true;
      expand();
    }
  }
  if (pathTop && !placed) {
    // The path's first step is outside the visible top helpers and is one of
    // the "more". Show it anyway, after them, and take it out of the count.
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
  helpersFolded = false,
  helpersRevealed = false,
  agents,
  oneLine = false,
  indentOffset = 0,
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
  /** The open chat's helper list is folded away (lead-helper-collapse). The
   *  "Opened by" line is not a helper and stays. */
  helpersFolded?: boolean;
  /** The lead's whole helper list has been revealed via "More helpers". */
  helpersRevealed?: boolean;
  /** The agent list, for the rows' real avatars. */
  agents?: readonly AgentEntry[];
  /** Sidekick's one-line panel keeps the compact indent with no vertical guide. */
  oneLine?: boolean;
  /** Extra left padding when the anchor lead row sits inside a folder. */
  indentOffset?: number;
  onShowAllHelpers?: () => void;
  /** The sidebar's own chat opener; see TeamRow. */
  onOpen?: (sessionKey: string, target: HTMLElement) => void;
  onNavigate?: () => void;
}) {
  if (!team) return null;

  const anchoredOnRoot = rootTeam !== undefined && !!currentKey && team.leads.length > 0;
  if (anchoredOnRoot) {
    // The root has nothing above it, and everything below it is one list.
    if (helpersFolded) return null;
    const { rows, moreCount } = rootAnchoredRows(
      team,
      rootTeam ?? null,
      currentKey,
      leadTeam ?? null,
      helpersRevealed,
    );
    if (rows.length === 0 && moreCount === 0) return null;
    return (
      <div className={oneLine ? "flex flex-col" : "relative flex flex-col"} data-testid="sidebar-team-helpers">
        {oneLine ? null : <HelperVerticalGuide indentOffset={indentOffset} />}
        {rows.map(({ row, current }) => (
          <TeamRow
            key={row.key}
            row={row}
            direction="helper"
            depth={oneLine ? row.depth : Math.max(1, row.depth)}
            agents={agents}
            current={current}
            oneLine={oneLine}
            indentOffset={indentOffset}
            onOpen={onOpen}
            onNavigate={onNavigate}
          />
        ))}
        <MoreHelpers count={moreCount} oneLine={oneLine} indentOffset={indentOffset} onClick={onShowAllHelpers} />
      </div>
    );
  }

  // Anchored on the open chat's own row: the chat that opened it, then its
  // helpers, both at the helpers' level under the row.
  const parent = team.leads[team.leads.length - 1];
  const { visible: helpers, overflow: hiddenHelpers } = capHelpers(team.helpers.active, helpersRevealed);
  const moreCount = team.helpers.moreCount + hiddenHelpers;
  const showHelpers = !helpersFolded && (helpers.length > 0 || moreCount > 0);
  if (!parent && !showHelpers) return null;
  const anchorDepth = team.current?.depth ?? team.leads.length;
  const underRow = anchorDepth + 1;
  return (
    <>
      {parent ? (
        <TeamRow
          row={parent}
          direction="opener"
          depth={oneLine ? underRow : 1}
          agents={agents}
          oneLine={oneLine}
          indentOffset={indentOffset}
          onOpen={onOpen}
          onNavigate={onNavigate}
        />
      ) : null}
      {showHelpers ? (
        <div className={oneLine ? "flex flex-col" : "relative flex flex-col"} data-testid="sidebar-team-helpers">
          {oneLine ? null : <HelperVerticalGuide indentOffset={indentOffset} />}
          {helpers.map((row) => (
            <TeamRow
              key={row.key}
              row={row}
              direction="helper"
              depth={oneLine ? row.depth : Math.max(1, row.depth - anchorDepth)}
              agents={agents}
              oneLine={oneLine}
              indentOffset={indentOffset}
              onOpen={onOpen}
              onNavigate={onNavigate}
            />
          ))}
          <MoreHelpers count={moreCount} oneLine={oneLine} indentOffset={indentOffset} onClick={onShowAllHelpers} />
        </div>
      ) : null}
    </>
  );
}
