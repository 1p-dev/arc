import { Suspense, useEffect, useRef } from "react";
import { ChevronRight, X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { QuietScroller } from "@/components/QuietScroller";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { useSurface } from "@/hooks/use-surface";
import { cn } from "@/lib/utils";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { assistPlace, menuItemAddress, menuItemOf, pageAddress, resolvePage } from "./chat-settings-address";
import { takeChatSettingsOpener } from "./chat-settings-opener";
import { ChatSettingsNav } from "./ChatSettingsNav";
import { LoadingLine } from "./LoadingLine";
import { useRevealSettingsItem } from "./reveal-settings-item";
import type { ChatSettingsArea, ChatSettingsChat } from "./contract";
import {
  BODY_DESKTOP,
  BODY_PHONE,
  FRAME_DESKTOP,
  FRAME_PHONE,
  PANE_TABS_DESKTOP,
  PANE_TABS_PHONE,
  PANE_TABS_ROW,
  PHONE_HEADER,
  PHONE_SCOPE,
  RAIL,
  RAIL_FRAME,
} from "./frame-layout";

/** The frame's close: the band's 32px round button, with the floating row's touch reach on a touch screen. */
function CloseButton() {
  return (
    <DialogClose asChild>
      <button type="button" aria-label="Close" data-chat-settings-close className={cn(PANEL_BAND_BUTTON, "relative")}>
        <X aria-hidden="true" className="h-4 w-4" />
        <ShellTouchReach />
      </button>
    </DialogClose>
  );
}

/**
 * The frame of the chat settings modal: the dialog, its title, its side menu, one flat list of the areas' items
 * (`ChatSettingsNav`: This chat's, then a line and All chats'), and the open item's pane. It knows nothing about any
 * page but what the contract says (`contract.ts`): it mounts the open page's component with the chat's session key,
 * whether the chat is read-only and, on the new chat page, the agent, and nothing else. The areas, and which page is
 * open, come from the caller (`ChatSettingsButton` reads them from the list in `tabs.ts` and the address).
 *
 * The pane's header, which does not scroll, holds the open item's title ("Compaction", "All chats › Messages",
 * This chat's "Messages"), the line that says what the page applies to ("These apply to this chat only."), and, for
 * an item of several pages, those pages as the house's strip of tabs (`ResponsiveTabHeader`: "Settings | History",
 * "Pinned | Add"; Frank, 2026-11-16: "move settings / history pinned/add into tabs on the right for those pages ...
 * into the sticky header"). The body scrolls under it, behind its fade. On a desktop it is a large dialog with the
 * menu down a rail on its left; on a phone, a sheet with a row of tabs per area under its title, the line and the
 * page's tabs at the top of the pane (`frame-layout.ts`). Both are one tree, so a window that crosses the breakpoint
 * keeps the open page's state.
 *
 * Radix gives the dialog its focus trap, Escape and the title and description that name it, and the menu its tab
 * roles; the menu gives the keyboard one list across the areas. Focus goes to the open item as the modal opens and
 * back to the control that opened it as it closes.
 */
export function ChatSettingsDialog({
  chat,
  areas,
  opensOn,
  open,
  activePage,
  activeItem = null,
  onSelectPage,
  onClose,
}: {
  chat: ChatSettingsChat;
  /** The areas this chat is shown, in the menu's order, each with the sections and pages that apply to it. */
  areas: readonly ChatSettingsArea[];
  /** The area an address that names no section opens (This chat, or the first area shown where it is not). */
  opensOn: string;
  open: boolean;
  /** The open page's address (`<section>/<page>`); one that names no page opens the nearest (`resolvePage`). */
  activePage: string | null;
  /** The setting the address names on the page, brought into view and marked for a moment. */
  activeItem?: string | null;
  onSelectPage: (address: string) => void;
  onClose: () => void;
}) {
  const wide = useSurface().desktop;
  // Where focus goes back to: taken when the modal opens, so it is this modal's own and a
  // dialog that is leaving cannot spend the next one's.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) returnFocusRef.current = takeChatSettingsOpener();
  }, [open]);
  const activeTriggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  useRevealSettingsItem(pageRef, open ? activeItem : null, activePage ?? "");
  // Let a nested dialog (such as the image cropper) take Escape and outside clicks.
  const blockIfCovered = (event: Event) => {
    const own = dialogRef.current;
    if (!own) return;
    const dialogs = document.querySelectorAll('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]');
    if (Array.from(dialogs).some((el) => Boolean(own.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))) event.preventDefault();
  };

  const active = resolvePage(areas, activePage, opensOn);
  if (!active) return null;
  const ActivePage = active.page.component;
  const item = menuItemOf(active.area, active.section, active.page);
  if (!item) return null;
  // The open item's place in words, the pane's title: "Compaction", "All chats › Display".
  const place = item.place;
  const titled = place.length > 1;
  // Its pages as tabs in the pane's header, when it has more than one.
  const pageTabs =
    item.pages.length > 1 ? (
      <ResponsiveTabHeader
        role="navigation"
        aria-label={`${item.label} pages`}
        data-chat-settings-page-tabs
        className={wide ? PANE_TABS_DESKTOP : PANE_TABS_PHONE}
        tabsClassName={PANE_TABS_ROW}
      >
        {item.pages.map((page) => {
          const address = pageAddress(item.section, page);
          return (
            <ResponsiveTab
              key={page.id}
              active={page === active.page}
              data-chat-settings-page={address}
              onClick={() => onSelectPage(address)}
            >
              {page.label}
            </ResponsiveTab>
          );
        })}
      </ResponsiveTabHeader>
    ) : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        ref={dialogRef}
        showCloseButton={false}
        data-chat-settings-dialog
        data-chat-settings-layout={wide ? "rail" : "sheet"}
        // The site assistant's location marker for a new modal (building-page-assistant), naming the page on screen.
        data-assist-surface={["Chat settings", ...assistPlace(active.area, active.section, active.page)].join(" › ")}
        data-chat-settings-area={active.area.id}
        className={wide ? FRAME_DESKTOP : FRAME_PHONE}
        // The sheet reaches the screen's foot: the dialog keeps the home indicator's room under the open page.
        safeArea={wide ? undefined : "foot"}
        onEscapeKeyDown={blockIfCovered}
        onPointerDownOutside={blockIfCovered}
        onInteractOutside={blockIfCovered}
        // Focus goes to the open page's item. Left to Radix it lands on the tab panel, the first tab stop when the
        // dialog mounts, which draws the page's focus ring round the whole panel.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          activeTriggerRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          const opener = returnFocusRef.current;
          returnFocusRef.current = null;
          if (!opener?.isConnected) return;
          event.preventDefault();
          opener.focus();
        }}
      >
        <Tabs
          value={item.key}
          onValueChange={(key) => {
            const address = menuItemAddress(areas, key);
            if (address) onSelectPage(address);
          }}
          orientation={wide ? "vertical" : "horizontal"}
          className={cn("flex min-h-0 min-w-0 flex-1", wide ? "flex-row" : "flex-col")}
        >
          <QuietScroller data-chat-settings-nav="" frameClassName={wide ? RAIL_FRAME : "shrink-0"} className={wide ? RAIL : PHONE_HEADER}>
            <div className={cn("flex min-w-0 items-start justify-between gap-3", wide ? "px-[9px]" : "px-4")}>
              {/* The rail's title is the sidebar's title row (15px); the sheet's heads the screen, a page heading. */}
              <DialogTitle className={cn("min-w-0 font-semibold text-foreground", wide ? "text-[15px] leading-6" : "text-xl leading-7")}>
                Chat settings
              </DialogTitle>
              {wide ? null : <CloseButton />}
            </div>
            <ChatSettingsNav areas={areas} activeItem={item.key} wide={wide} activeTriggerRef={activeTriggerRef} />
          </QuietScroller>
          <div data-chat-settings-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
            {wide ? (
              <div className="flex shrink-0 items-start justify-between gap-4 pl-8 pr-6 pt-5">
                <div className="min-w-0">
                  {/* The open item's title over its pane ("Compaction", "All chats › Display"); on a phone the menu's
                      rows say it. Hidden from assistive technology, which already hears it as the menu's tab and the
                      panel's name, so the headings run Chat settings (h2), then the page's own groups (h3). */}
                  <p
                    aria-hidden="true"
                    data-chat-settings-pane-title
                    className="flex min-w-0 items-center gap-1.5 text-xl font-semibold leading-8 text-foreground"
                  >
                    {titled ? (
                      <>
                        <span className="shrink-0 text-muted-foreground">{place[0]}</span>
                        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={2} />
                      </>
                    ) : null}
                    <span className="truncate">{place[place.length - 1]}</span>
                  </p>
                  {/* What the open page applies to, this chat or every chat: the list holds both, so the page says. */}
                  <DialogDescription data-chat-settings-scope className="text-xs leading-4 text-muted-foreground">
                    {active.section.description ?? active.area.description}
                  </DialogDescription>
                </div>
                <CloseButton />
              </div>
            ) : (
              <DialogDescription data-chat-settings-scope className={PHONE_SCOPE}>
                {active.section.description ?? active.area.description}
              </DialogDescription>
            )}
            {pageTabs}
            {/* The scroller itself is the tab panel. */}
            <TabsContent asChild value={item.key} className={wide ? BODY_DESKTOP : BODY_PHONE}>
              <QuietScroller frameClassName="flex-1">
                {/* A page's code the first time it opens: nothing for a moment, then the line (`LoadingLine`). */}
                <div ref={pageRef} className="contents">
                  <Suspense fallback={<LoadingLine>Loading…</LoadingLine>}>
                    {/* Keyed on the chat and the page: a page's own state never carries to another chat or page. */}
                    <ActivePage
                      key={`${chat.sessionKey ?? chat.agentId} ${active.address}`}
                      sessionKey={chat.sessionKey}
                      readOnly={chat.readOnly}
                      agentId={chat.agentId}
                    />
                  </Suspense>
                </div>
              </QuietScroller>
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
