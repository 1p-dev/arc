import type { RefObject } from "react";
import { Settings } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useChatSettingsRoute } from "./useChatSettingsRoute";

/**
 * "Chat settings…" in the chat's actions menu: the keyboard's and the phone's
 * way to the modal that the gear opens. It sets the same address, so the modal
 * is the one the gear owns. Focus goes back to `returnFocusTo` (the menu's
 * trigger) when the modal closes, because the item leaves with its menu.
 */
export function ChatSettingsMenuItem({
  sessionKey,
  readOnly = false,
  returnFocusTo,
}: {
  sessionKey: string;
  readOnly?: boolean;
  returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  const route = useChatSettingsRoute({ sessionKey, readOnly });
  if (!route.available) return null;
  return (
    <DropdownMenuItem onSelect={() => route.open(undefined, returnFocusTo?.current)}>
      <Settings aria-hidden="true" className="mr-2 h-4 w-4" />
      Chat settings…
    </DropdownMenuItem>
  );
}
