import { useRef, type ReactNode } from "react";
import { Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ChatSettingsDialog } from "./ChatSettingsDialog";
import { useChatSettingsRoute } from "./useChatSettingsRoute";

/**
 * The gear that opens the "Chat settings" modal. It is self-contained: it owns
 * the modal and reads which pages apply and which is open from the chat's
 * address, so it can stand in any bar (the strip beside the chat input, the
 * new chat page's own place for it) without a change; the bar only lends it the
 * look of its buttons. The actions menu's item and the information panel's link
 * open the same modal through the same address (`ChatSettingsMenuItem`,
 * `ChatSettingsLink`).
 *
 * It shows in a read-only chat too: the pages are given `readOnly` and show what
 * they hold without changing it. On the new chat page there is no chat yet
 * (`sessionKey` null), so the modal holds All chats alone and opens there. With
 * no page that applies there is no gear.
 */
export function ChatSettingsButton({
  sessionKey,
  readOnly = false,
  agentId,
  ownsModal = true,
  className,
  iconStroke,
  reach,
}: {
  /** The chat's session key; null on the new chat page, before the chat exists. */
  sessionKey: string | null;
  readOnly?: boolean;
  /** The agent the settings are for where no session key names it (the agent the new chat starts with). */
  agentId?: string;
  /**
   * False for a second gear that only opens the modal, through the address, while another gear for the same page
   * stays mounted and owns it (the new chat page's gear in its strip, kept while the gear shows elsewhere).
   */
  ownsModal?: boolean;
  /** The bar's button look (size, tone, hover); the gear brings a plain ghost icon button without one. */
  className?: string;
  iconStroke?: number;
  /** The bar's touch-reach overlay, drawn inside the button. */
  reach?: ReactNode;
}) {
  const route = useChatSettingsRoute({ sessionKey, readOnly, agentId });
  const buttonRef = useRef<HTMLButtonElement>(null);
  if (!route.available) return null;

  return (
    <>
      <Button
        ref={buttonRef}
        type="button"
        variant="ghost"
        size="icon"
        className={cn("relative rounded-full", className)}
        aria-label="Chat settings"
        title="Chat settings"
        aria-haspopup="dialog"
        aria-expanded={route.isOpen}
        data-state={route.isOpen ? "open" : "closed"}
        data-chat-settings-button
        onClick={() => route.open(undefined, buttonRef.current)}
      >
        <Settings aria-hidden="true" className="h-4 w-4" strokeWidth={iconStroke} />
        {reach}
      </Button>
      {ownsModal ? (
        <ChatSettingsDialog
          chat={{ sessionKey, readOnly, agentId }}
          areas={route.areas}
          opensOn={route.opensOn}
          open={route.isOpen}
          activePage={route.activePage}
          activeItem={route.activeItem}
          onSelectPage={route.selectPage}
          onClose={route.close}
        />
      ) : null}
    </>
  );
}
