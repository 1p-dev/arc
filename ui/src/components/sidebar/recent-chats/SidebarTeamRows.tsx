import { ChevronDown, ChevronUp } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import type { SessionTeam, SessionTeamRow } from "@/hooks/useSessionTeam";

/**
 * The team of the selected chat, slid open in place around its row.
 *
 * Lead chain above (up triangles), helper chats below (down triangles). The
 * leads always show, however long the chain; the helpers show those active in
 * the last 24 hours and then a "More helpers" row for the rest, which the
 * gateway counts in SQL rather than returning.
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
  onNavigate,
}: {
  row: SessionTeamRow;
  direction: "lead" | "helper";
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const Triangle = direction === "lead" ? ChevronUp : ChevronDown;
  const description = row.description?.trim() || undefined;
  return (
    <button
      type="button"
      data-testid={`team-row-${direction}`}
      onClick={() => {
        navigate(keyToPath(row.key));
        onNavigate?.();
      }}
      className={cn(
        "flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left transition-colors",
        "text-[12px] text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
      )}
      // Indent by level so a three-deep team reads as a shape rather than a list.
      style={{ paddingLeft: `${8 + Math.min(row.depth, 4) * 8}px` }}
    >
      <Triangle className="h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />
      <img
        src={getAgentAvatarUrl({ id: row.agentId })}
        onError={handleAvatarError({ id: row.agentId })}
        alt=""
        className="h-4 w-4 shrink-0 rounded-full object-cover"
        draggable={false}
      />
      {/* The chat's name leads; what the spawner said it is for sits under it,
          on one line, and only when there is something to say. */}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{teamRowTitle(row)}</span>
        {description ? (
          <span className="block truncate text-[11px] leading-4 opacity-70">{description}</span>
        ) : null}
      </span>
    </button>
  );
}

export function SidebarTeamRows({
  team,
  position,
  onShowAllHelpers,
  onNavigate,
}: {
  team: SessionTeam | null;
  /** "above" renders the lead chain, "below" the helpers. */
  position: "above" | "below";
  onShowAllHelpers?: () => void;
  onNavigate?: () => void;
}) {
  if (!team) return null;

  if (position === "above") {
    if (team.leads.length === 0) return null;
    return (
      <div className="flex flex-col" data-testid="sidebar-team-leads">
        {team.leads.map((row) => (
          <TeamRow key={row.key} row={row} direction="lead" onNavigate={onNavigate} />
        ))}
      </div>
    );
  }

  if (team.helpers.active.length === 0 && team.helpers.moreCount === 0) return null;
  return (
    <div className="flex flex-col" data-testid="sidebar-team-helpers">
      {team.helpers.active.map((row) => (
        <TeamRow key={row.key} row={row} direction="helper" onNavigate={onNavigate} />
      ))}
      {team.helpers.moreCount > 0 ? (
        <button
          type="button"
          data-testid="sidebar-team-more-helpers"
          onClick={onShowAllHelpers}
          className="py-1 pl-4 pr-2 text-left text-[12px] text-muted-foreground transition-colors hover:text-foreground"
        >
          {`More helpers (${team.helpers.moreCount})`}
        </button>
      ) : null}
    </div>
  );
}
