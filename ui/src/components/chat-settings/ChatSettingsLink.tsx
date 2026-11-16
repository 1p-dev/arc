import type { RefObject } from "react";
import { Link } from "react-router-dom";
import { Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { rememberChatSettingsOpener } from "./chat-settings-opener";
import { useChatSettingsRoute } from "./useChatSettingsRoute";

/**
 * A real link to the chat's settings (the chat's own address with
 * `?settings=<tab>`), for the information panel. A plain click opens the modal
 * through the router, and a modified click or "copy link" keeps the address.
 * `onNavigate` lets the panel close itself; focus goes back to `returnFocusTo`
 * (the panel's trigger) when the modal closes.
 */
export function ChatSettingsLink({
  sessionKey,
  readOnly = false,
  returnFocusTo,
  onNavigate,
}: {
  sessionKey: string;
  readOnly?: boolean;
  returnFocusTo?: RefObject<HTMLElement | null>;
  onNavigate?: () => void;
}) {
  const route = useChatSettingsRoute({ sessionKey, readOnly });
  if (!route.available) return null;
  return (
    <Button asChild variant="ghost" className="h-8 w-full justify-start px-3 text-sm font-normal">
      <Link
        to={route.linkTo()}
        state={route.linkState}
        onClick={() => {
          rememberChatSettingsOpener(returnFocusTo?.current);
          onNavigate?.();
        }}
      >
        <Settings aria-hidden="true" className="mr-2 h-4 w-4" />
        Chat settings
      </Link>
    </Button>
  );
}
