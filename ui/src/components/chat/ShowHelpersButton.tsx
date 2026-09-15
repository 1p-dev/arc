import { Network } from "lucide-react";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import type { SessionTeam } from "@/hooks/useSessionTeam";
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
 * Opens the team tree, from the composer's action row (operator ruling
 * 2026-09-15: after the attach button, same height, same layer, its own
 * tooltip like the others).
 *
 * Shown ONLY when the team has more than two levels. A plain parent and child
 * is already the whole story on the avatar strip; a tree of two nodes is not
 * worth a modal.
 */
export function ShowHelpersButton({
  team,
  onOpen,
  className,
}: {
  team: SessionTeam | null;
  onOpen: () => void;
  className?: string;
}) {
  if (!hasTeamLevels(team)) return null;
  return (
    <ComposerActionTooltip
      icon={<Network className="h-4 w-4" />}
      title="Helpers"
      description="Show every level of the team working on this chat."
    >
      <button
        type="button"
        data-testid="show-helpers-button"
        aria-label="Show helpers"
        onClick={onOpen}
        className={cn(
          "flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:h-8 md:w-8",
          className,
        )}
      >
        <Network className="h-5 w-5 md:h-4 md:w-4" aria-hidden="true" />
      </button>
    </ComposerActionTooltip>
  );
}
