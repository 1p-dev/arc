/**
 * The gateway's half of the web UI notification channel (N-03): binds live
 * browser connections and targeted event fan-out into `createWebUiNotificationChannel`
 * and registers it in the process-wide notification channel registry.
 */

import {
  connectedWebUiBrowserConnIds,
  createWebUiNotificationChannel,
  hasConnectedWebUiBrowser,
  registerNotificationChannel,
  WEB_UI_ALERT_EVENT,
  type WebUiBrowserConnection,
} from "../notifications/index.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast.js";

export type GatewayWebUiNotificationsParams = {
  /** Every live gateway connection. */
  connections: () => Iterable<WebUiBrowserConnection>;
  /** Targeted broadcast so web UI alerts reach connected browsers only (never phone sockets). */
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
};

/**
 * Register the web UI (`in-app`) notification channel for this gateway.
 * Starting again replaces the previous registration, so an in-process restart
 * is safe. Returns an unregister callback for clean teardown.
 */
export function startGatewayWebUiNotifications(params: GatewayWebUiNotificationsParams): () => void {
  const channel = createWebUiNotificationChannel({
    hasConnectedBrowser: () => hasConnectedWebUiBrowser(params.connections()),
    emitAlert: (payload) => {
      const connIds = connectedWebUiBrowserConnIds(params.connections());
      if (connIds.size === 0) {
        return;
      }
      params.broadcastToConnIds(WEB_UI_ALERT_EVENT, payload, connIds, { dropIfSlow: true });
    },
  });
  return registerNotificationChannel(channel);
}
