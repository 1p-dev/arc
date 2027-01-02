import type { Ref } from "react";
import { AppRailTile } from "@/components/app-rail/AppRailTile";
import type { AppRailPresentation } from "@/components/app-rail/app-rail-types";
import { OperatorAvatarFace } from "@/components/OperatorAvatar";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";

export interface SidebarRailCardProps {
  presentation: AppRailPresentation;
  /** Whether his own panel or sheet is open. */
  panelOpen?: boolean;
  /** Ref attached to the button for focus return and outside-press exclusion. */
  triggerRef?: Ref<HTMLElement>;
  /** Opens or closes his own panel (desktop) or sheet (phone). */
  onOpenPanel?: () => void;
}

/**
 * The person at the foot of the app rail: who their contact card says they are, never Branding. On a computer a press
 * opens his own panel in the sidebar's place; on a phone it opens the same panel as a full-height sheet over the Menu.
 */
export function SidebarRailCard({
  presentation,
  panelOpen = false,
  triggerRef,
  onOpenPanel,
}: SidebarRailCardProps) {
  const operator = useOperatorIdentity();
  const [firstName] = operator.displayName.trim().split(/\s+/);
  const name = firstName || operator.displayName;
  const face = (
    <span className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-sidebar-primary leading-none text-sidebar-primary-foreground [corner-shape:round]">
      <OperatorAvatarFace initialsClassName="text-sm" />
    </span>
  );

  return (
    <AppRailTile
      ref={triggerRef}
      data-sidebar-panel-trigger=""
      presentation={presentation}
      tooltipLabel={operator.displayName.trim() || name}
      aria-label={`${name}, account`}
      aria-haspopup="dialog"
      aria-expanded={panelOpen}
      onClick={(event) => {
        event.preventDefault();
        onOpenPanel?.();
      }}
      entry={{
        name,
        current: false,
        here: false,
        lit: panelOpen,
        look: { kind: "face", face },
      }}
    />
  );
}
