/**
 * The web UI as a notification channel (D5, D11, N-03).
 *
 * Separates the browser alert (the bell lighting, pop-up, sound) from the
 * inbox record (which is always written first). Declares all seven D11
 * capabilities, including:
 * - `addressing`: self-registered browser sessions
 * - `navigation.openFreshChat: true`: opening a fresh chat from a notice
 * - `testable: true`
 * - `canDeliverNow()`: true iff at least one web UI browser is connected
 */

import { appConnectionOf, type AppMarkedClient } from "../apps/permissions/index.js";
import { GATEWAY_CLIENT_NAMES, isWebchatClient, normalizeGatewayClientName } from "../utils/message-channel.js";
import {
  isInboxEntryNotificationKind,
  type NotificationAction,
  type NotificationChannel,
  type NotificationChannelCapabilities,
  type NotificationDeliveryInput,
  type NotificationDeliveryResult,
  type NotificationKind,
  type NotificationLevel,
  type NotificationUpdateInput,
} from "./contract.js";

export const WEB_UI_NOTIFICATION_CHANNEL_ID = "in-app";

/** Gateway event pushed to connected web UI browsers when the web UI channel alerts or updates. */
export const WEB_UI_ALERT_EVENT = "notification.web.alert";

/**
 * Lightweight browser alert frame. Carries metadata only (never raw message
 * bodies or secrets); the web UI reads item text via `operator.listRequests` /
 * `operator.getRequest`.
 */
export type WebUiAlertPayload = {
  readonly type: "deliver" | "update";
  readonly itemId?: string;
  readonly kind?: NotificationKind;
  readonly level?: NotificationLevel;
  readonly tags?: readonly string[];
  readonly chatId?: string;
  readonly senderAgentId?: string;
  readonly expectReply?: boolean;
  readonly actionKind?: NotificationAction["kind"];
  readonly navigation?: { readonly openItem?: boolean };
  readonly outcome?: NotificationUpdateInput["outcome"];
  readonly ts: number;
};

/** Subset of a live gateway client connection needed to identify a web UI browser. */
export type WebUiBrowserConnection = {
  readonly connId: string;
  readonly connect: {
    readonly client?: { readonly id?: string | null; readonly mode?: string | null } | null;
    readonly role?: string | null;
    readonly scopes?: readonly string[] | null;
  };
  readonly internal?: {
    readonly localRuntimeCapability?: unknown;
  } & NonNullable<NonNullable<AppMarkedClient>["internal"]>;
};

const WEB_UI_WRITE_SCOPES = new Set(["operator.write", "operator.admin"]);

/** Clients that are never web UI browsers, even if they connect with `mode: "webchat"`. */
const NON_BROWSER_CLIENTS = new Set<string>([
  GATEWAY_CLIENT_NAMES.IOS_APP,
  GATEWAY_CLIENT_NAMES.ANDROID_APP,
  GATEWAY_CLIENT_NAMES.APP,
]);

/**
 * True when a gateway connection is a connected web UI browser (Control UI or
 * webchat), excluding phone apps (`player-one-ios`, `player-one-android`),
 * CLI, nodes, Arc apps, probes, and internal runtime clients.
 */
export function isConnectedWebUiBrowser(connection: WebUiBrowserConnection): boolean {
  if (Boolean(connection.internal?.localRuntimeCapability) || appConnectionOf(connection) !== undefined) {
    return false;
  }
  const role = connection.connect.role ?? "operator";
  if (role !== "operator") {
    return false;
  }
  const scopes = connection.connect.scopes;
  if (Array.isArray(scopes) && !scopes.some((scope) => WEB_UI_WRITE_SCOPES.has(scope))) {
    return false;
  }
  const client = connection.connect.client;
  if (!client) {
    return false;
  }
  const name = normalizeGatewayClientName(client.id);
  if (name && NON_BROWSER_CLIENTS.has(name)) {
    return false;
  }
  return isWebchatClient(client) || name === GATEWAY_CLIENT_NAMES.CONTROL_UI;
}

/** Conn ids of every connected web UI browser. */
export function connectedWebUiBrowserConnIds(connections: Iterable<WebUiBrowserConnection>): Set<string> {
  const ids = new Set<string>();
  for (const connection of connections) {
    if (isConnectedWebUiBrowser(connection)) {
      ids.add(connection.connId);
    }
  }
  return ids;
}

/** True when at least one web UI browser is connected right now. */
export function hasConnectedWebUiBrowser(connections: Iterable<WebUiBrowserConnection>): boolean {
  for (const connection of connections) {
    if (isConnectedWebUiBrowser(connection)) {
      return true;
    }
  }
  return false;
}

export type WebUiNotificationChannelDeps = {
  /** Live check: whether at least one web UI browser is connected right now. */
  hasConnectedBrowser: () => boolean;
  /** Deliver the alert payload to connected web UI browsers. */
  emitAlert: (payload: WebUiAlertPayload) => void;
  now?: () => number;
};

const WEB_UI_CAPABILITIES: NotificationChannelCapabilities = {
  id: WEB_UI_NOTIFICATION_CHANNEL_ID,
  label: "Web UI",
  description: "Alert in connected browsers (bell, pop-up, and sound).",
  addressing: { kind: "self-registered", unit: "browser" },
  payload: { content: "full", markdown: true },
  answering: { modes: ["open-item", "buttons"], buttonDispatch: "gateway-rpc" },
  canUpdate: true,
  navigation: { openItem: true, openChat: true, openFreshChat: true },
  testable: true,
};

/** Build the web UI `NotificationChannel` over injected browser presence and event emitter. */
export function createWebUiNotificationChannel(deps: WebUiNotificationChannelDeps): NotificationChannel {
  const now = deps.now ?? Date.now;
  return {
    id: WEB_UI_NOTIFICATION_CHANNEL_ID,
    declare(): NotificationChannelCapabilities {
      return WEB_UI_CAPABILITIES;
    },
    canDeliverNow() {
      return deps.hasConnectedBrowser() ? { ok: true } : { ok: false, reason: "no_browser_connected" };
    },
    async deliver(input: NotificationDeliveryInput): Promise<NotificationDeliveryResult> {
      if (!deps.hasConnectedBrowser()) {
        // Testing the browser alert or delivering a non-inbox reply alert requires
        // a live browser connection so strategies like `one-after-another` fail
        // over cleanly. Real inbox items are already durably recorded (D5), so
        // the browser alert is a best-effort side effect and in-app still counts
        // as delivered.
        if (input.kind === "test" || input.kind === "reply") {
          return { ok: false, error: "no_browser_connected" };
        }
        return { ok: true };
      }
      const itemId = input.itemId?.trim() || undefined;
      const openItem = Boolean(itemId && isInboxEntryNotificationKind(input.kind));
      deps.emitAlert({
        type: "deliver",
        ...(itemId ? { itemId } : {}),
        kind: input.kind,
        level: input.level,
        tags: input.tags,
        ...(input.chatId ? { chatId: input.chatId } : {}),
        ...(input.senderAgentId ? { senderAgentId: input.senderAgentId } : {}),
        expectReply: input.expectReply,
        ...(input.action ? { actionKind: input.action.kind } : {}),
        ...(openItem ? { navigation: { openItem: true } } : {}),
        ts: now(),
      });
      return { ok: true };
    },
    async update(input: NotificationUpdateInput): Promise<boolean> {
      if (!deps.hasConnectedBrowser()) {
        return false;
      }
      deps.emitAlert({
        type: "update",
        itemId: input.itemId,
        outcome: input.outcome,
        ts: now(),
      });
      return true;
    },
  };
}
