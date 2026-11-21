/**
 * Closes an Arc app's live sockets the moment its credential ends: revoked, expired, its app removed, the device that
 * minted it removed or revoked, or the gateway shutting down (`apps/app-credential.ts`). Every call on such a socket is
 * refused already (`apps/permissions/`); this cuts it off rather than leaving it open and answering nothing, and the
 * page sees the close and mints again.
 *
 * Wired once per gateway beside the connection table (`server-runtime-state.ts`), and undone when that state is torn
 * down. One log line per ending batch, with the reasons and how many sockets closed.
 */

import { getAppCredentialStore, type AppCredentialStore } from "../apps/app-credential.js";
import { APP_SESSION_ENDED_EVT, appsLog, type AppsLog } from "../apps/apps-log.js";
import { appConnectionOf } from "../apps/permissions/index.js";
import type { GatewayWsClient } from "./server/ws-types.js";

export const APP_SESSION_ENDED_CLOSE_CODE = 1008;
export const APP_SESSION_ENDED_CLOSE_REASON = "app session ended";

export function closeAppConnectionsWhenEnded(
  clients: Iterable<GatewayWsClient>,
  deps: { sessions?: AppCredentialStore; log?: AppsLog } = {},
): () => void {
  const sessions = deps.sessions ?? getAppCredentialStore();
  const log = deps.log ?? appsLog();
  return sessions.onRevoke((ended) => {
    const gone = new Set(ended.map((entry) => entry.record.credential));
    let closed = 0;
    for (const client of clients) {
      const app = appConnectionOf(client);
      if (!app || !gone.has(app.credential)) {
        continue;
      }
      try {
        client.socket.close(APP_SESSION_ENDED_CLOSE_CODE, APP_SESSION_ENDED_CLOSE_REASON);
        closed += 1;
      } catch {
        // A socket that is already closing has nothing left to close.
      }
    }
    const reasons = [...new Set(ended.map((entry) => entry.reason))].toSorted().join(",");
    log.info({ evt: APP_SESSION_ENDED_EVT, count: ended.length, reasons, closed });
  });
}
