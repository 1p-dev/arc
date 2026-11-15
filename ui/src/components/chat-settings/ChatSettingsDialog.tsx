import { Suspense, useEffect, useRef } from "react";
import { ChevronRight, X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { useSurface } from "@/hooks/use-surface";
import { cn } from "@/lib/utils";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { firstPageOf, pagePlace, resolvePage } from "./chat-settings-address";
import { takeChatSettingsOpener } from "./chat-settings-opener";
import { ChatSettingsNav } from "./ChatSettingsNav";
import { LoadingLine } from "./LoadingLine";
import type { ChatSettingsArea, ChatSettingsChat } from "./contract";
import { BODY_DESKTOP, BODY_PHONE, FRAME_DESKTOP, FRAME_PHONE, PHONE_HEADER, RAIL } from "./frame-layout";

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
 * The frame of the chat settings modal: the dialog, its title, the choice of area at the top of its side menu (All
 * chats or This chat), the area's sections and their pages (`ChatSettingsNav`), and the open page's body. It knows
 * nothing about any page but what the contract says (`contract.ts`): it draws one item per page of the open area's
 * sections, mounts the open page's component with the chat's session key, whether the chat is read-only and, on the new
 * chat page, the agent, and nothing else. The areas, and which page is open, come from the caller (`ChatSettingsButton` reads them from the list
 * in `tabs.ts` and the address). Choosing an area opens its first page.
 *
 * On a desktop it is a large dialog with the menu down a rail on its left and the open page's place over its pane
 * (its section, then the page); on a phone, a sheet with a row of tabs per section under its title
 * (`frame-layout.ts`). Both are one tree, so a window that crosses the breakpoint keeps the open page's state.
 *
 * Radix gives the dialog its focus trap, Escape and the title and description that name it, and the pages their
 * tab roles; the menu gives the keyboard one list across the sections. Focus goes to the open page's item as the
 * modal opens and back to the control that opened it as it closes.
 */
export function ChatSettingsDialog({
  chat,
  areas,
  opensOn,
  open,
  activePage,
  onSelectPage,
  onClose,
}: {
  chat: ChatSettingsChat;
  /** The areas this chat is shown, each with the sections and pages that apply to it. */
  areas: readonly ChatSettingsArea[];
  /** The area an address that names no section opens (This chat, or the first area shown where it is not). */
  opensOn: string;
  open: boolean;
  /** The open page's address (`<section>/<page>`); one that names no page opens the nearest (`resolvePage`). */
  activePage: string | null;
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

  const active = resolvePage(areas, activePage, opensOn);
  if (!active) return null;
  const ActivePage = active.page.component;
  // The page's place in words: its section, then the page, or the section alone when it shows one page.
  const place = pagePlace(active.area, active.section, active.page);
  const titled = place.length > 1;
  // For the site assistant, the area as well, once.
  const where = place[0] === active.area.label ? place : [active.area.label, ...place];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-chat-settings-dialog
        data-chat-settings-layout={wide ? "rail" : "sheet"}
        // The site assistant's location marker for a new modal (building-page-assistant), naming the page on screen.
        data-assist-surface={["Chat settings", ...where].join(" › ")}
        data-chat-settings-area={active.area.id}
        className={wide ? FRAME_DESKTOP : FRAME_PHONE}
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
          value={active.address}
          onValueChange={onSelectPage}
          orientation={wide ? "vertical" : "horizontal"}
          className={cn("flex min-h-0 min-w-0 flex-1", wide ? "flex-row" : "flex-col")}
        >
          <div data-chat-settings-nav className={wide ? RAIL : PHONE_HEADER}>
            <div className={cn("flex min-w-0 items-start justify-between gap-3", wide ? "px-[9px]" : "px-4")}>
              <div className="min-w-0">
                {/* The rail's title is the sidebar's title row (15px); the sheet's heads the screen, a page heading. */}
                <DialogTitle className={cn("font-semibold text-foreground", wide ? "text-[15px] leading-6" : "text-xl leading-7")}>
                  Chat settings
                </DialogTitle>
                <DialogDescription className="mt-0.5 text-xs leading-4 text-muted-foreground">
                  {active.area.description}
                </DialogDescription>
              </div>
              {wide ? null : <CloseButton />}
            </div>
            {areas.length > 1 ? (
              // The two areas, the house's segmented control spanning the menu: choosing one opens its first page.
              <div data-chat-settings-areas className={wide ? undefined : "mt-3 px-4"}>
                <SegmentedFilter
                  label="Settings for"
                  value={active.area.id}
                  options={areas.map((area) => ({ value: area.id, label: area.label }))}
                  fill
                  onChange={(areaId) => {
                    const area = areas.find((entry) => entry.id === areaId);
                    const address = area ? firstPageOf(area) : null;
                    if (address) onSelectPage(address);
                  }}
                />
              </div>
            ) : null}
            <ChatSettingsNav
              area={active.area}
              activeAddress={active.address}
              wide={wide}
              activeTriggerRef={activeTriggerRef}
            />
          </div>
          <div data-chat-settings-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
            {wide ? (
              <div className="flex shrink-0 items-center justify-between gap-4 pl-8 pr-6 pt-5">
                {/* The open page's place over its pane, as a page's title over a page (the section, then the page); on a
                    phone the rows under the title say it. Hidden from assistive technology, which already hears it
                    as the section's tab list, the tab and the panel's name, so the headings run Chat settings (h2),
                    then the menu's titles and the page's own groups (h3). */}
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
                <CloseButton />
              </div>
            ) : null}
            <TabsContent value={active.address} className={wide ? BODY_DESKTOP : BODY_PHONE}>
              {/* A page's code the first time it opens: nothing for a moment, then the line (`LoadingLine`). */}
              <Suspense fallback={<LoadingLine>Loading…</LoadingLine>}>
                {/* Keyed on the chat and the page: a page's own state never carries to another chat or page. */}
                <ActivePage
                  key={`${chat.sessionKey ?? chat.agentId} ${active.address}`}
                  sessionKey={chat.sessionKey}
                  readOnly={chat.readOnly}
                  agentId={chat.agentId}
                />
              </Suspense>
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
