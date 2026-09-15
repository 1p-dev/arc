import { Network } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { hasTeam, type SessionTeam } from "@/hooks/useSessionTeam";
import { cn } from "@/lib/utils";

/**
 * Opens the team tree, beside the chat-input avatar strip.
 *
 * Shown ONLY when the chat has more than one level: it has helpers, or it is
 * itself a helper. A chat with neither has nothing to open, and an icon that
 * opens an empty modal is worse than no icon at all.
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
  if (!hasTeam(team)) return null;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="show-helpers-button"
            aria-label="Show helpers"
            onClick={onOpen}
            className={cn(
              "flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground",
              className,
            )}
          >
            <Network className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">Show helpers</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
