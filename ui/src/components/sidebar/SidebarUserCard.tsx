import { ChevronRight, Trash2 } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { Sheet, SheetTrigger } from "@/components/ui/sheet";
import { TrashIconContextMenu } from "@/components/TrashIconContextMenu";
import { saveConfig, defaultConfig, loadConfig, getPlayerOneAuthUrl, isDirectMode } from "@/gateway/settings";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { clearAllDeviceTokens } from "@/gateway/device-identity";
import type { GatewayClient } from "@/gateway/client";
import { endSessionUrlFrom, leaveForEndSession } from "@/lib/platform-sign-in";
import { cn } from "@/lib/utils";
import { AccountPanel } from "./account-panel/AccountPanel";

/** Where the account panel slides out from: the right edge of the sidebar the card sits in. */
function sidebarEdge(card: HTMLElement | null): number {
  const column = card?.closest("[data-sidebar-navigation-scope]");
  return column ? Math.round(column.getBoundingClientRect().right) : 0;
}

/**
 * The bottom of the main sidebar (private-repo/1p/plans/ui-shell/ rulings 12 and 13, B11,
 * B32): the person's card (picture, name, the line under it, a chevron) that
 * opens the account panel (Frank, 2026-11-15: the side panel of the Admin hubs
 * mockup B, in place of the small menu), and Trash beside it while it holds
 * something. The mock's `.user-row`: a 4px gap, 8px side margins, the card at 7px by 8px
 * padding with 10px corners, and Trash an icon button with its count badge,
 * as tall as the card beside it (operator, 2026-11-11: the mock's 32px button
 * hovered as a small box next to the tall card, and pointing just under it
 * landed on the card).
 *
 * Nothing here hides the sidebar any more: that is the top-left icon's job
 * (SidebarToggle, ruling 19), and Admin lives in the panel, not on a gear.
 *
 * `mt-auto` is what pins it to the bottom, so it stays put when the chat list
 * above it is short.
 */
export interface SidebarUserCardProps {
  drawer: boolean;
  /** Rendered avatar: an <img> when one resolves, otherwise the initials. */
  userAvatar: ReactNode;
  /** The operator's name and the line under it, from their contact card. */
  operatorName: string;
  operatorDescription?: string;
  /** The operator's own contact card, which the panel's head opens. */
  operatorCardPath: string;
  trashCount: number;
  gateway: GatewayClient;
  setEmptyTrashOpen: (open: boolean) => void;
  /** Pins a peeking sidebar first (or closes the drawer after), then routes. */
  navigateAfterSidebarReveal: (to: string) => void;
  onNavigate?: () => void;
}

export function SidebarUserCard({
  drawer,
  userAvatar,
  operatorName,
  operatorDescription,
  operatorCardPath,
  trashCount,
  gateway,
  setEmptyTrashOpen,
  navigateAfterSidebarReveal,
  onNavigate,
}: SidebarUserCardProps): ReactNode {
  const onTrash = useLocation().pathname === "/trash";
  const cardRef = useRef<HTMLButtonElement>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [edge, setEdge] = useState(0);
  const changePanel = (open: boolean) => {
    if (open && !drawer) setEdge(sidebarEdge(cardRef.current));
    setPanelOpen(open);
  };
  return (
    <div data-sidebar-user-row className="mt-auto flex shrink-0 items-center gap-1 px-2 pb-2.5 pt-1.5">
      <Sheet open={panelOpen} onOpenChange={changePanel}>
        {/* The open look keys on aria-expanded, never data-state (ui-components, B60). */}
        <SheetTrigger asChild>
          <button
            ref={cardRef}
            type="button"
            data-sidebar-touch-target
            title="Account and Admin"
            className="group flex min-w-0 flex-1 items-center gap-[9px] rounded-[10px] px-2 py-[7px] text-left transition-colors hover:bg-sidebar-accent aria-expanded:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring"
          >
            {/*
             * Avatar precedence:
             *   1. the operator's card's picture (Contacts, their own card)
             *   2. a Gravatar for the card's name if email-shaped
             *   3. initials -- text fallback
             * Brand logos do NOT show here -- this card is the person,
             * not the company. Decorative: the name beside it is the label.
             */}
            <span
              aria-hidden="true"
              data-sidebar-user-avatar
              className="flex h-[26px] w-[26px] shrink-0 items-center justify-center overflow-hidden rounded-full [corner-shape:round] bg-sidebar-primary text-sidebar-primary-foreground"
            >
              {userAvatar}
            </span>
            <span className="min-w-0 flex-1 leading-[1.2]">
              {/* The demo's `.user .who`: 14px at the regular weight, 1.2 line
                  height (the medium weight is the project row's, not this). */}
              <span className="block truncate text-sm font-normal leading-[1.2] text-sidebar-foreground">{operatorName}</span>
              {operatorDescription && (
                <span className="block truncate text-[11px] text-muted-foreground">{operatorDescription}</span>
              )}
            </span>
            {/* Points the way the panel opens, and turns over while it is open
                (operator, 2026-10-13, for the menu), by transform only (B7). */}
            <ChevronRight
              className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150 group-aria-expanded:rotate-180 motion-reduce:transition-none"
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </button>
        </SheetTrigger>
        <AccountPanel
          drawer={drawer}
          edge={edge}
          userAvatar={userAvatar}
          operatorName={operatorName}
          {...(operatorDescription ? { operatorDescription } : {})}
          operatorCardPath={operatorCardPath}
          onClose={() => setPanelOpen(false)}
          onOpen={navigateAfterSidebarReveal}
          onHelp={onNavigate}
          onLogout={async () => {
            let endSessionUrl: string | null = null;
            if (!isDirectMode()) {
              try {
                const config = loadConfig();
                const api = createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => config.sidecarToken);
                endSessionUrl = endSessionUrlFrom(await api.logout());
              } catch { /* best-effort */ }
            }
            // A platform-backed session ends at the auth server too, so the
            // next sign-in asks for the password again rather than silently
            // signing the person back in. The leave starts before the local
            // clear: the clear brings up the login page, which would otherwise
            // leave for the auth server's sign-in and cancel this (#68). The
            // page stays until the auth server answers, so the clear still runs.
            if (endSessionUrl) leaveForEndSession(endSessionUrl);
            saveConfig({ ...defaultConfig });
            clearAllDeviceTokens();
            gateway.disconnect();
            onNavigate?.();
          }}
        />
      </Sheet>
      {trashCount > 0 && (
        // The menu's wrapper is the row's flex item, so it is what stretches to
        // the card's height; the button fills it (the wrapper is a flex row).
        <TrashIconContextMenu className="self-stretch" onEmpty={() => setEmptyTrashOpen(true)}>
          <button
            type="button"
            data-sidebar-touch-target
            onClick={() => navigateAfterSidebarReveal("/trash")}
            aria-current={onTrash ? "page" : undefined}
            className={cn(
              "relative flex shrink-0 items-center justify-center rounded-[10px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring",
              // The row's height is the card's; the button stretches to it,
              // never shorter than a compact control (or a phone's 44px reach).
              drawer ? "min-h-11 w-11" : "min-h-8 w-11",
              onTrash
                ? "bg-sidebar-accent text-sidebar-foreground"
                : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground",
            )}
            title={`Trash (${trashCount})`}
            aria-label={`Trash, ${trashCount} ${trashCount === 1 ? "chat" : "chats"}`}
          >
            {/* The count hangs off the bin's top-right corner, not the button's:
                the button is as tall as the account card, and a badge on its
                corner floated well above the icon (operator, 2026-11-11). */}
            <span className="relative flex">
              <Trash2 className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              <span
                data-trash-count-badge
                className="absolute -top-2.5 left-2.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-4 text-destructive-foreground tabular-nums"
              >
                {trashCount > 99 ? "99+" : trashCount}
              </span>
            </span>
          </button>
        </TrashIconContextMenu>
      )}
    </div>
  );
}
