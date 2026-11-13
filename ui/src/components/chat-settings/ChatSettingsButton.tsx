import { useRef, type ReactNode } from "react";
import { Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ChatSettingsDialog } from "./ChatSettingsDialog";
import { useChatSettingsRoute } from "./useChatSettingsRoute";

/**
 * The gear that opens the "Chat settings" modal. It is self-contained: it owns
 * the modal and reads which pages apply and which is open from the chat's
 * address, so it can stand in any bar (today the chat's top-left pill, later
 * the strip beside the composer) without a change; the bar only lends it the
 * look of its buttons. The actions menu's item and the information panel's link
 * open the same modal through the same address (`ChatSettingsMenuItem`,
 * `ChatSettingsLink`).
 *
 * It shows in a read-only chat too: the pages are given `readOnly` and show what
 * they hold without changing it. With no page that applies there is no gear.
 */
export function ChatSettingsButton({
  sessionKey,
  readOnly = false,
  className,
  iconStroke,
  reach,
}: {
  sessionKey: string;
  readOnly?: boolean;
  /** The bar's button look (size, tone, hover); the gear brings a plain ghost icon button without one. */
  className?: string;
  iconStroke?: number;
  /** The bar's touch-reach overlay, drawn inside the button. */
  reach?: ReactNode;
}) {
  const route = useChatSettingsRoute({ sessionKey, readOnly });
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
      <ChatSettingsDialog
        chat={{ sessionKey, readOnly }}
        areas={route.areas}
        opensOn={route.opensOn}
        open={route.isOpen}
        activePage={route.activePage}
        onSelectPage={route.selectPage}
        onClose={route.close}
      />
    </>
  );
}
