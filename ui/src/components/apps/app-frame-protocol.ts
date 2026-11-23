/**
 * The frame protocol between an Arc app's sandboxed frame and the page that hosts it: one contract, spoken by the
 * SDK the runtime serves into the frame (`runtime/assets/apps/sdk.js`, a plain script with no build step) and by
 * this page. The two cannot import each other, so `app-frame-protocol.sdk-parity.test.ts` runs the SDK against
 * these names.
 *
 * - The served document's head holds `<meta name="player-one-app-instance" content="<instanceId>">` and the SDK.
 * - The SDK posts `{ type: READY, instanceId }` to its parent once per load, to target origin `"*"`: an opaque frame
 *   cannot name its parent's origin, and nothing secret is in it.
 * - The host accepts it only from its own frame's window, from origin `"null"`, naming the instance it minted, and
 *   only the first one for the load (`app-bridge-handshake.ts`). It answers `{ type: CONNECTED, instanceId }` and
 *   transfers one `MessagePort`.
 * - Over the port, frame to host: `{ t: "req", id, method, params }`, and `{ t: "open", chat }` to ask the page to open
 *   a chat (`app-open-chat.ts` decides whether it does; nothing is answered). Host to frame: `{ t: "res", id, ok,
 *   payload, error }`, `{ t: "evt", event, payload, seq }` and `{ t: "status", status }`.
 */

export const APP_INSTANCE_META = "player-one-app-instance";
export const APP_SDK_FILE = "__sdk.js";
export const APP_READY = "player-one-app:ready";
export const APP_CONNECTED = "player-one-app:connected";

export const APP_PORT_KINDS = { req: "req", res: "res", evt: "evt", status: "status", open: "open" } as const;

/** What the frame is told about the app's own connection. */
export const APP_STATUSES = ["connecting", "connected", "disconnected"] as const;
export type AppStatus = (typeof APP_STATUSES)[number];

/**
 * The codes the host answers with itself, without asking the runtime. Every other `error` is the runtime's own, or
 * the reason the app's connection gave no answer (`not_connected`, `connection_lost`, `timeout`).
 */
export const APP_HOST_ERRORS = {
  invalidRequest: "invalid_request",
  notAllowed: "not_allowed",
  tooManyRequests: "too_many_requests",
} as const;

export type AppPortError = { code: string; message: string };

export type AppPortRequest = { t: "req"; id: string | number; method: string; params?: Record<string, unknown> };

export type AppPortMessage =
  | { t: "res"; id: string | number; ok: boolean; payload?: unknown; error?: AppPortError }
  | { t: "evt"; event: string; payload: unknown; seq?: number }
  | { t: "status"; status: AppStatus };
