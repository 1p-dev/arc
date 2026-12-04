import { Network } from "lucide-react";
import { useContext, type ReactElement } from "react";
import { OrgPopupLazy } from "@/components/org-popup/OrgPopupLazy";
import { preloadOrgPopup } from "@/components/org-popup/org-preload";
import { prefetchOrgSnapshot } from "@/components/org-popup/useOrgSnapshot";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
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
 *
 * It opens the organisation pop-up (`components/org-popup/`): a popover over
 * the strip on a desktop, the bottom sheet on a phone. With no `popup` it only
 * calls `onOpen`, as before.
 */
export type OrgPopupControl = { open: boolean; onOpenChange: (open: boolean) => void; sessionKey: string };

export function ShowHelpersButton({
  team,
  onOpen,
  popup,
  onTooltipOpen,
  className,
}: {
  team: SessionTeam | null;
  onOpen?: () => void;
  popup?: OrgPopupControl;
  /** Fires as the tooltip opens, so the strip's "+N" list can close. */
  onTooltipOpen?: () => void;
  /** The anchor's place in the row: its gap to the fold beside it. */
  className?: string;
}) {
  const gw = useContext(GatewayContext);
  if (!hasTeamLevels(team) && !popup?.open) return null;
  // The chunk and the first read start when the person's pointer or focus arrives, so the pop-up opens from cache.
  const warm = () => {
    if (!popup) return;
    void preloadOrgPopup();
    prefetchOrgSnapshot(gw, popup.sessionKey);
  };
  const button = (
    <button
      type="button"
      data-testid="show-helpers-button"
      aria-label={popup ? "Show the organisation" : "Show helpers"}
      onClick={onOpen}
      onPointerEnter={warm}
      onFocus={warm}
      // The same layers as a face (see AVATAR_BUTTON_CLASS in AgentSlider).
      className={cn(AVATAR_STACK_BUTTON_CLASS, "z-40 hover:z-50 focus-visible:z-50", className)}
    >
      <span className={cn(AVATAR_STACK_FACE_CLASS, "text-muted-foreground group-hover:text-foreground")}>
        <Network className="h-4 w-4" aria-hidden="true" />
      </span>
    </button>
  );
  const withTooltip = (trigger: ReactElement) => (
    <Tooltip
      onOpenChange={(next) => {
        if (next) onTooltipOpen?.();
      }}
    >
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side="top" arrow className="p-3">
        <div className="w-48 text-left">
          <div className="text-sm font-semibold leading-5 text-popover-foreground">{popup ? "Organisation" : "Helpers"}</div>
          <div className="mt-0.5 text-xs leading-4 text-muted-foreground">
            {popup ? "What needs you, recent chats and the whole team." : "Show every level of the team working on this chat."}
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
  if (!popup) return withTooltip(button);
  return (
    <ResponsivePopover
      open={popup.open}
      onOpenChange={popup.onOpenChange}
      trigger={button}
      wrapTrigger={withTooltip}
      title="Organisation"
      titleHidden
      description="What needs you, your recent chats and the organisation as a tree."
      popover={{
        side: "top",
        align: "end",
        sideOffset: 14,
        collisionPadding: 12,
        "aria-label": "Organisation",
        // Programmatic focus elsewhere must not snap an open inbox pop-up shut; real outside clicks still dismiss via pointerdown.
        onFocusOutside: (event) => event.preventDefault(),
        className: "w-[430px] max-w-[calc(100vw-24px)] overflow-hidden rounded-[18px] p-0",
      }}
    >
      {(surface) => (
        <OrgPopupLazy sessionKey={popup.sessionKey} sheet={surface === "sheet"} onClose={() => popup.onOpenChange(false)} />
      )}
    </ResponsivePopover>
  );
}
