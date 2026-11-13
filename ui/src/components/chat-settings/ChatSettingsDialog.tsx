import { Suspense, useEffect, useRef } from "react";
import { Loader2, X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { useSurface } from "@/hooks/use-surface";
import { cn } from "@/lib/utils";
import { takeChatSettingsOpener } from "./chat-settings-opener";
import type { ChatSettingsChat, ChatSettingsTab } from "./contract";
import {
  BODY_DESKTOP,
  BODY_PHONE,
  FRAME_DESKTOP,
  FRAME_PHONE,
  PHONE_HEADER,
  PHONE_STRIP,
  PHONE_STRIP_TAB,
  RAIL,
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
 * The frame of the chat settings modal: the dialog, its title, the tabs and the open tab's body. It knows nothing
 * about any tab but what the contract says (`contract.ts`): it draws one tab per entry of the list it is given,
 * mounts the open entry's component with the chat's session key and whether the chat is read-only, and nothing
 * else. The list, and which tab is open, come from the caller (`ChatSettingsButton` reads them from the list in
 * `tabs.ts` and the address).
 *
 * On a desktop it is a large dialog with the tabs down a rail on its left and the open tab's title over its pane;
 * on a phone, a sheet with the tabs in a strip under its title (`frame-layout.ts`). Both are one tree, so a window
 * that crosses the breakpoint keeps the open tab's state.
 *
 * Radix gives the dialog its focus trap, Escape and the title and description that name it, and the tabs their
 * roles, labels and arrow keys (up and down on the rail, left and right on the strip). Focus goes to the open tab
 * as the modal opens and back to the control that opened it as it closes.
 */
export function ChatSettingsDialog({
  chat,
  tabs,
  open,
  activeTabId,
  onSelectTab,
  onClose,
}: {
  chat: ChatSettingsChat;
  /** The tabs that apply to this chat. */
  tabs: readonly ChatSettingsTab[];
  open: boolean;
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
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

  const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  if (!active) return null;
  const ActiveTab = active.component;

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
        // The site assistant's location marker for a new modal (building-page-assistant), naming the tab on screen.
        data-assist-surface={`Chat settings › ${active.label}`}
        className={wide ? FRAME_DESKTOP : FRAME_PHONE}
        // Focus goes to the open tab. Left to Radix it lands on the tab panel (the tabs are not yet a tab stop when
        // the dialog mounts), which draws the page's focus ring round the whole panel.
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
          value={active.id}
          onValueChange={onSelectTab}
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
                  These apply to this chat only.
                </DialogDescription>
              </div>
              {wide ? null : <CloseButton />}
            </div>
            <TabsList
              variant={wide ? "rail" : "underline"}
              aria-label="Chat settings sections"
              className={wide ? undefined : PHONE_STRIP}
            >
              {tabs.map((tab) => (
                <TabsTrigger
                  key={tab.id}
                  ref={tab.id === active.id ? activeTriggerRef : undefined}
                  value={tab.id}
                  variant={wide ? "rail" : "underline"}
                  className={wide ? undefined : PHONE_STRIP_TAB}
                >
                  <span className="truncate">{tab.label}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <div data-chat-settings-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
            {wide ? (
              <div className="flex shrink-0 items-center justify-between gap-4 pl-8 pr-6 pt-5">
                {/* The open tab's name over its pane, as a page's title over a page; on a phone the strip under the
                    title says it. Hidden from assistive technology, which already hears it as the tab and the
                    panel's name, so the headings run Chat settings (h2) then the tab's own sections (h3). */}
                <p
                  aria-hidden="true"
                  data-chat-settings-pane-title
                  className="min-w-0 truncate text-xl font-semibold leading-8 text-foreground"
                >
                  {active.label}
                </p>
                <CloseButton />
              </div>
            ) : null}
            <TabsContent value={active.id} className={wide ? BODY_DESKTOP : BODY_PHONE}>
              <Suspense
                fallback={
                  <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                    Loading {active.label.toLowerCase()}…
                  </p>
                }
              >
                {/* Keyed on the chat: a tab's own state never carries from one chat to another. */}
                <ActiveTab key={chat.sessionKey} sessionKey={chat.sessionKey} readOnly={chat.readOnly} />
              </Suspense>
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
