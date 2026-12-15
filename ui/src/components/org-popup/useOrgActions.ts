import { useMemo } from "react";
import { useOpenChat } from "@/hooks/useOpenChat";

export type OrgActions = {
  open: (sessionKey: string) => void;
};

/**
 * Opens any chat clicked in the organisation pop-up, closing the pop-up first.
 */
export function useOrgActions(onClose: () => void): OrgActions {
  const openChat = useOpenChat();
  return useMemo(
    () => ({
      open: (sessionKey: string) => {
        onClose();
        openChat(sessionKey);
      },
    }),
    [openChat, onClose],
  );
}
