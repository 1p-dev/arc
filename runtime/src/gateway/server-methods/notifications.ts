/**
 * `notifications.*` gateway RPC handlers (notifications plan Step 2 / N-11).
 *
 * Exposes live notification channel declarations (`listNotificationChannelDeclarations`)
 * with per-request runtime snapshot memoisation and deterministic UI ordering so
 * pages and agents read channel capabilities without hardcoded channel lists (D11).
 */

import {
  listNotificationChannelDeclarations,
  sortNotificationChannelDeclarations,
} from "../../notifications/index.js";
import type { GatewayRequestHandlers } from "./types.js";

function readParamsObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

export const notificationsHandlers: GatewayRequestHandlers = {
  // List declared notification channels with their capabilities and live availability.
  "notifications.channels.list": async ({ params: raw, respond }) => {
    const params = readParamsObject(raw);
    const includeHidden = params.includeHidden === true;
    const channels = sortNotificationChannelDeclarations(
      listNotificationChannelDeclarations({ includeHidden }),
    );
    respond(true, { channels });
  },
};
