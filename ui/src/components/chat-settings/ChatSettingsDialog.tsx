import { Suspense, useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { takeChatSettingsOpener } from "./chat-settings-opener";
import type { ChatSettingsChat, ChatSettingsTab } from "./contract";

/**
 * The frame of the chat settings modal: the dialog, its title, the strip of
 * tabs and the open tab's body. It knows nothing about any tab but what the
 * contract says (`contract.ts`): it draws one trigger per entry of the list it
 * is given, mounts the open entry's component with the chat's session key and
 * whether the chat is read-only, and nothing else. The list, and which tab is
 * open, come from the caller (`ChatSettingsButton` reads them from the list in
 * `tabs.ts` and the address).
 *
 * Radix gives the dialog its focus trap, Escape and the title and description
 * that name it, and the tabs their roles, labels and arrow keys. Focus goes
 * back to the control that opened the modal.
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
        data-chat-settings-dialog
        // The site assistant's location marker for a new modal (building-page-assistant), naming the tab on screen.
        data-assist-surface={`Chat settings › ${active.label}`}
        // The chat's own controls float above every dialog (they stand at z-60 over the page), 10px down and 32px
        // tall: on a phone the dialog keeps 44px above and below, so its title is never under them.
        className="flex h-[calc(100dvh-5.5rem)] max-h-[calc(100dvh-5.5rem)] w-[calc(100vw-1rem)] max-w-none flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:h-[min(42rem,85vh)] sm:max-h-[85vh] sm:w-[calc(100vw-2rem)] sm:max-w-2xl"
        // Focus goes to the open tab. Left to Radix it lands on the tab panel (the strip is not yet a tab stop when the
        // dialog mounts), which draws the page's focus ring round the whole panel.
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
        <DialogHeader className="shrink-0 space-y-1 px-5 pb-3 pr-12 pt-5 text-left">
          <DialogTitle className="text-base font-semibold leading-6">Chat settings</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            These apply to this chat only.
          </DialogDescription>
        </DialogHeader>
        <Tabs value={active.id} onValueChange={onSelectTab} className="flex min-h-0 flex-1 flex-col">
          <TabsList variant="underline" aria-label="Chat settings sections" className="shrink-0 px-5">
            {tabs.map((tab) => (
              <TabsTrigger
                key={tab.id}
                ref={tab.id === active.id ? activeTriggerRef : undefined}
                value={tab.id}
                variant="underline"
                className="pt-3 focus-visible:ring-inset focus-visible:ring-offset-0"
              >
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent
            value={active.id}
            className="mt-0 min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-5 py-5"
          >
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
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
