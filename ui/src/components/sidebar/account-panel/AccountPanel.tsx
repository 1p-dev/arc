import type { CSSProperties, ReactNode } from "react";
import { SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { AccountPanelAdmin } from "./AccountPanelAdmin";
import { AccountPanelFoot } from "./AccountPanelFoot";
import { AccountPanelHead } from "./AccountPanelHead";

/** The gap between the sidebar's edge and the panel, and round its other sides, on a desktop (the mockup's 8px). */
const GAP_PX = 8;
/** Two tiles a row at about 175px each, the mockup's tile size. */
const DESKTOP_WIDTH_PX = 400;

/** The panel is a column: the person and Admin scroll, the foot with Log out stays in sight at the bottom. */
const PANEL =
  "flex flex-col gap-0 overflow-hidden border-0 bg-background p-0 text-foreground shadow-floating motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none";
/** Out from the sidebar's edge: a fade and a 16px slide, so it never crosses the sidebar (ui-motion: a panel arriving). */
const PANEL_DESKTOP =
  "bottom-2 top-2 rounded-[20px] ease-out data-[state=closed]:duration-150 data-[state=open]:duration-200 data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:slide-out-to-left-2 data-[state=open]:slide-in-from-left-4";
/** A full-height sheet from the left over the drawer, a strip of the dimmed screen left to tap (ui-motion: a sheet). */
const PANEL_PHONE =
  "bottom-0 top-0 h-dvh w-[calc(100vw-2rem)] max-w-[26rem] rounded-r-[20px] ease-[cubic-bezier(0.32,0.72,0,1)] data-[state=closed]:duration-[250ms] data-[state=open]:duration-[400ms] sm:max-w-[26rem]";
const BODY = "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain";
const OVERLAY_DESKTOP = "bg-black/25 duration-200 dark:bg-black/50";
const OVERLAY_PHONE = "bg-black/40 dark:bg-black/60";
/** The phone's safe areas: the left on the sheet, the top on what scrolls, the bottom on the foot. */
const PHONE_LEFT: CSSProperties = { paddingLeft: "env(safe-area-inset-left, 0px)" };
const PHONE_TOP: CSSProperties = { paddingTop: "calc(env(safe-area-inset-top, 0px) + 16px)" };
const PHONE_BOTTOM: CSSProperties = { paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 16px)" };

/**
 * The panel's Escape is its own. Radix hands it over in the document's capture phase, before anything else sees it,
 * and the panel closes as usual; stopping it there keeps it from the document's own keydown listeners after it. One
 * of those is the floating sidebar's (useSidebarPeek), which put the sidebar away under the panel while tabs were
 * open. With the panel closed, the next Escape reaches them as before.
 */
const keepEscapeHere = (event: KeyboardEvent) => event.stopPropagation();

export interface AccountPanelProps {
  /** The phone's drawer: a full-height sheet. Otherwise the desktop's panel beside the sidebar. */
  drawer: boolean;
  /** The sidebar's right edge in px on a desktop: the panel slides out from it and the dim starts there. */
  edge: number;
  userAvatar?: ReactNode;
  operatorName: string;
  operatorDescription?: string;
  operatorCardPath: string;
  onClose: () => void;
  /** Opens a page through the sidebar's navigation (pins a peek first; closes the drawer after). */
  onOpen: (to: string) => void;
  onHelp?: () => void;
  onLogout: () => void | Promise<void>;
}

/**
 * The account panel (Frank, 2026-11-15, the Admin hubs mockup B): opened from the person's card at the foot of the
 * sidebar, it slides out from the sidebar's edge over the dimmed page, the sidebar itself left undimmed. The person at
 * the top, the Admin pages used most as big tiles with a list under them, then the theme, Help and Log out, which
 * stay at the bottom while the rest scrolls on a short window (at 800px tall nothing needs to). It is a
 * modal Radix dialog (the shadcn Sheet): focus goes in and is held there, Escape and a press outside close it, picking
 * anything closes it, and focus returns to the card. On a phone it is a full-height sheet from the side.
 *
 * Mounted inside the card's `Sheet` root, so it exists only while open, and only then does a tile read its hint.
 */
export function AccountPanel({
  drawer,
  edge,
  userAvatar,
  operatorName,
  operatorDescription,
  operatorCardPath,
  onClose,
  onOpen,
  onHelp,
  onLogout,
}: AccountPanelProps) {
  const pick = (to: string) => {
    onClose();
    onOpen(to);
  };
  return (
    <SheetContent
      side={drawer ? "left" : null}
      showCloseButton={false}
      onEscapeKeyDown={keepEscapeHere}
      data-account-panel
      data-presentation={drawer ? "phone" : "desktop"}
      overlayClassName={drawer ? OVERLAY_PHONE : OVERLAY_DESKTOP}
      overlayStyle={drawer ? undefined : { left: edge }}
      className={cn(PANEL, drawer ? PANEL_PHONE : PANEL_DESKTOP)}
      style={
        drawer
          ? PHONE_LEFT
          : { left: edge + GAP_PX, width: DESKTOP_WIDTH_PX, maxWidth: `calc(100vw - ${edge + 2 * GAP_PX}px)` }
      }
    >
      <SheetTitle className="sr-only">Your account</SheetTitle>
      <SheetDescription className="sr-only">
        Your contact card, the Admin pages used most, the theme for this browser, help and Log out.
      </SheetDescription>
      <div data-account-panel-body className={cn(BODY, drawer ? "px-4" : "px-5 pt-4")} style={drawer ? PHONE_TOP : undefined}>
        <AccountPanelHead
          drawer={drawer}
          userAvatar={userAvatar}
          operatorName={operatorName}
          {...(operatorDescription ? { operatorDescription } : {})}
          operatorCardPath={operatorCardPath}
          onPick={pick}
        />
        <AccountPanelAdmin drawer={drawer} onPick={pick} />
        {/* The scroll-edge fade (ui-surfaces), which is also the body's 16px foot: it covers nothing while all of it
            fits, and sticks to the foot's edge, fading what scrolls under it, while it does not. The body has no
            bottom padding, because a sticky box keeps inside its scroller's padding and would sit over the content. */}
        <div aria-hidden="true" className="pointer-events-none sticky bottom-0 -mt-4 h-4 shrink-0 bg-gradient-to-t from-background" />
      </div>
      <AccountPanelFoot
        drawer={drawer}
        className={drawer ? "px-4" : "px-5 pb-4"}
        style={drawer ? PHONE_BOTTOM : undefined}
        onClose={onClose}
        onHelp={onHelp}
        onLogout={onLogout}
      />
    </SheetContent>
  );
}
