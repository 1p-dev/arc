import { useEffect, useState } from "react";

import { useGateway } from "@/gateway/hooks";
import { getCachedSessionIndexEntry, loadSessionIndexEntry, type SessionIndexRow } from "@/gateway/sessionIndexReadCache";
import { chatPathForSessionKey } from "@/lib/chat-routes";

/** A chat the catalogue still holds and that is not in the trash. */
function isOpenable(row: SessionIndexRow | null): row is SessionIndexRow {
  return row !== null && row.deletedAt === null && (row as { trashed?: boolean }).trashed !== true;
}

/**
 * Where a share's own chat opens in the app, or null when there is no chat to
 * open: the share has none (a public link), the chat was deleted or is in the
 * trash, or the catalogue has not answered. A title only becomes a link once the
 * chat is known to be there, so a row never offers a link to nothing.
 */
export function useShareChatPath(sessionKey: string | null): string | null {
  const gateway = useGateway();
  const [row, setRow] = useState<SessionIndexRow | null>(() =>
    sessionKey ? getCachedSessionIndexEntry(gateway, sessionKey) : null,
  );

  useEffect(() => {
    if (!sessionKey) {
      setRow(null);
      return;
    }
    let current = true;
    setRow(getCachedSessionIndexEntry(gateway, sessionKey));
    loadSessionIndexEntry(gateway, sessionKey)
      .then((loaded) => {
        if (current) setRow(loaded);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [gateway, sessionKey]);

  return sessionKey && isOpenable(row) ? chatPathForSessionKey(sessionKey) : null;
}
