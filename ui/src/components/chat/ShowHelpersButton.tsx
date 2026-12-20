import { Network } from "lucide-react";
import { useContext, useEffect, useMemo, useState, type ReactElement } from "react";
import { OrgPopupLazy } from "@/components/org-popup/OrgPopupLazy";
import { preloadOrgPopup } from "@/components/org-popup/org-preload";
import { workingSummaryOf } from "@/components/org-popup/org-model";
import { prefetchOrgSnapshot, useOrgSnapshot } from "@/components/org-popup/useOrgSnapshot";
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

export type OrgPopupControl = { open: boolean; onOpenChange: (open: boolean) => void; sessionKey: string };

const COUNT_TICK_MS = 30_000;

/**
 * The organisation icon at the left end of the helpers strip. Shows how many
 * chats and helpers are working right now in a neutral colour, turning amber
 * only when a working chat is paused or blocked. Replaces the strip's "+N"
 * overflow badge on multi-level teams.
 */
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
  /** The anchor's place in the row: its gap to the face beside it. */
  className?: string;
}) {
  const gw = useContext(GatewayContext);
  const visible = hasTeamLevels(team) || Boolean(popup?.open);
  const { snapshot } = useOrgSnapshot(popup?.sessionKey ?? "", visible && Boolean(popup?.sessionKey));
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!visible || !popup?.sessionKey) return;
    const id = window.setInterval(() => setNow(Date.now()), COUNT_TICK_MS);
    return () => window.clearInterval(id);
  }, [visible, popup?.sessionKey]);

  const { working, stuck } = useMemo(() => workingSummaryOf(snapshot, now), [snapshot, now]);

  if (!visible) return null;

  const hasCount = working > 0;
  const isStuck = stuck > 0;

  const warm = () => {
    if (!popup) return;
    void preloadOrgPopup();
    prefetchOrgSnapshot(gw, popup.sessionKey);
  };

  const ariaLabel = popup
    ? hasCount
      ? isStuck
        ? `What's happening: ${working} working, ${stuck} paused or blocked`
        : `What's happening: ${working} working`
      : "What's happening"
    : "Show helpers";

  const button = hasCount ? (
    <button
      type="button"
      data-testid="show-helpers-button"
      data-working-count={working}
      data-stuck-count={stuck}
      aria-label={ariaLabel}
      onClick={onOpen}
      onPointerEnter={warm}
      onFocus={warm}
      className={cn(
        "group relative z-40 inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full border-2 border-card bg-muted px-2.5 text-xs font-semibold tabular-nums shadow-[0_1px_4px_rgba(13,13,18,0.3)] transition-[box-shadow,background-color,color] duration-150 ease-out [corner-shape:round] hover:z-50 hover:shadow-[0_10px_20px_-6px_rgba(13,13,18,0.4)] focus-visible:z-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 data-[state=open]:z-50 data-[state=open]:shadow-[0_10px_20px_-6px_rgba(13,13,18,0.4)] motion-reduce:transition-none",
        isStuck ? "text-[hsl(var(--tone-warning-fg))]" : "text-foreground",
        className,
      )}
    >
      <Network
        className={cn(
          "h-3.5 w-3.5 shrink-0 transition-colors",
          isStuck ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground group-hover:text-foreground",
        )}
        aria-hidden="true"
      />
      <span>{working}</span>
      {isStuck ? (
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[hsl(var(--status-warn))] [corner-shape:round]"
        />
      ) : null}
    </button>
  ) : (
    <button
      type="button"
      data-testid="show-helpers-button"
      aria-label={ariaLabel}
      onClick={onOpen}
      onPointerEnter={warm}
      onFocus={warm}
      className={cn(AVATAR_STACK_BUTTON_CLASS, "z-40 hover:z-50 focus-visible:z-50", className)}
    >
      <span className={cn(AVATAR_STACK_FACE_CLASS, "[corner-shape:round] text-muted-foreground group-hover:text-foreground")}>
        <Network className="h-4 w-4" aria-hidden="true" />
      </span>
    </button>
  );

  const tooltipText = popup
    ? hasCount
      ? isStuck
        ? `${working} working right now, ${stuck} paused or blocked.`
        : `${working} working right now across the team.`
      : "Active chats and recent completed work."
    : "Show every level of the team working on this chat.";

  const withTooltip = (trigger: ReactElement) => (
    <Tooltip
      onOpenChange={(next) => {
        if (next) onTooltipOpen?.();
      }}
    >
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side="top" arrow className="p-3">
        <div className="w-48 text-left">
          <div className="text-sm font-semibold leading-5 text-popover-foreground">
            {popup ? "What's happening" : "Helpers"}
          </div>
          <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{tooltipText}</div>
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
      title="What's happening"
      titleHidden
      description="Running chats grouped under their leads and recently completed work."
      popover={{
        side: "top",
        align: "end",
        sideOffset: 10,
        collisionPadding: 12,
        arrow: true,
        "aria-label": "What's happening",
        onFocusOutside: (event) => event.preventDefault(),
        // Cap to the room Radix leaves above the trigger so the pop-up stays inside short windows; keep overflow on the inner body so the arrow nub is never clipped.
        className:
          "flex max-h-[min(690px,var(--radix-popover-content-available-height,calc(100dvh-5.5rem)))] w-[400px] max-w-[calc(100vw-24px)] flex-col rounded-[14px] p-0",
      }}
    >
      {(surface) => (
        <OrgPopupLazy sessionKey={popup.sessionKey} sheet={surface === "sheet"} onClose={() => popup.onOpenChange(false)} />
      )}
    </ResponsivePopover>
  );
}
