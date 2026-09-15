import { Network } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { SessionTeam } from "@/hooks/useSessionTeam";
import { AVATAR_STACK_BUTTON_CLASS, AVATAR_STACK_FACE_CLASS } from "@/lib/avatarStack";
import { cn } from "@/lib/utils";

/**
 * True when the team has three or more levels: a root, a helper, and a helper
 * of that helper. `depthMax` is the deepest row under the root and comes with
 * every `session_team.get` answer, so this costs no second request.
 */
export function hasTeamLevels(team: SessionTeam | null | undefined): boolean {
  if (!team) return false;
  return team.depthMax >= 2;
}

/**
 * The map icon on the avatar strip (operator rulings 2026-09-15): at the
 * strip's left end, past the "+N" fold, in its own container like the faces
 * (the same ring, shadow, opaque fill and hover lift),
 * with its own tooltip. Rendered inside the strip's TooltipProvider.
 *
 * Shown ONLY when the team has more than two levels. A plain parent and child
 * is already the whole story on the strip; a tree of two nodes is not worth a
 * modal. `depthMax` is the team's, so every chat in a deep team shows it.
 */
export function ShowHelpersButton({
  team,
  onOpen,
  onTooltipOpen,
  className,
}: {
  team: SessionTeam | null;
  onOpen: () => void;
  /** Fires as the tooltip opens, so the strip's "+N" list can close. */
  onTooltipOpen?: () => void;
  /** The anchor's place in the row: its gap to the fold beside it. */
  className?: string;
}) {
  if (!hasTeamLevels(team)) return null;
  return (
    <Tooltip
      onOpenChange={(next) => {
        if (next) onTooltipOpen?.();
      }}
    >
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid="show-helpers-button"
          aria-label="Show helpers"
          onClick={onOpen}
          // The same layers as a face (see AVATAR_BUTTON_CLASS in AgentSlider).
          className={cn(AVATAR_STACK_BUTTON_CLASS, "z-40 hover:z-50 focus-visible:z-50", className)}
        >
          <span className={cn(AVATAR_STACK_FACE_CLASS, "text-muted-foreground group-hover:text-foreground")}>
            <Network className="h-4 w-4" aria-hidden="true" />
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" arrow className="p-3">
        <div className="w-48 text-left">
          <div className="text-sm font-semibold leading-5 text-popover-foreground">Helpers</div>
          <div className="mt-0.5 text-xs leading-4 text-muted-foreground">
            Show every level of the team working on this chat.
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}
