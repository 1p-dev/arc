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
 * - Over the port, frame to host: `{ t: "req", id, method, params }`; `{ t: "open", kind, ref, draft? }` to ask the page
 *   to open a chat, session, agent or job, or an outside https page (`link`) in a new tab (`app-open.ts` decides
 *   whether it does; nothing is answered); `{ t: "view",
 *   query }` to say what the app shows now, as a query its own address would carry (`app-view.ts`), so a reload, a
 *   tab and a pop-out come back to it; and `{ t: "popout" }` to move the app to a window of its own (a panel tab
 *   only). Host to frame: `{ t: "res", id, ok, payload, error }`, `{ t: "evt", event, payload, seq }`, `{ t: "status",
 *   status }`, `{ t: "theme", mode }`, Arc's own light or dark, on connect and on every change, and `{ t: "context",
 *   context }`, the page's context (`AppContext`: project, agent, chat, person, theme, locale), whole, on connect and
 *   on every change.
 * - The project an app works in is the host's word, never the app's. The host stamps `project` on every request it
 *   sends on the app's own connection (the field is on the gateway's request frame, `app-socket.ts`), and tells the
 *   gateway the project on connect and on every switch (`apps.session.context`, which the relay refuses an app). The
 *   frame's `req` has no such field: whatever else it carries is dropped.
 */

export const APP_INSTANCE_META = "player-one-app-instance";
export const APP_SDK_FILE = "__sdk.js";
export const APP_READY = "player-one-app:ready";
export const APP_CONNECTED = "player-one-app:connected";

export const APP_PORT_KINDS = {
  req: "req",
  res: "res",
  evt: "evt",
  status: "status",
  open: "open",
  canOpen: "canOpen",
  canOpenRes: "canOpenRes",
  view: "view",
  popout: "popout",
  theme: "theme",
  context: "context",
  navigate: "navigate",
  voiceCapture: "voiceCapture",
  voiceCaptureRes: "voiceCaptureRes",
} as const;

/** Strict format for a host-parsed inbox entry id pushed to the frame over `{ t: "navigate", entryId }`. */
const ENTRY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isValidEntryId(raw: unknown): raw is string {
  return typeof raw === "string" && ENTRY_ID_RE.test(raw);
}

/** Parse and validate `?entry=<id>` from the host page's own URL search string; returns null if absent or invalid. */
export function parseEntryIdParam(search: string): string | null {
  if (!search) return null;
  const raw = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).get("entry");
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return isValidEntryId(trimmed) ? trimmed : null;
}

/**
 * Mount key for `AppPageAt`: for Live arc (`arc-live`), strips `entry` from `search` so opening `?entry=<id>`
 * while Live arc is already open pushes `{ t: "navigate", entryId }` over the port instead of remounting the iframe
 * and discarding unsent input. Any other query change (such as switching `?chat=`) still mounts a fresh session.
 */
export function appPageMountKey(projectId: string | undefined, name: string, search: string): string {
  if (name === "arc-live" && search) {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    params.delete("entry");
    const rest = params.toString();
    return `${projectId ?? ""}/${name}${rest ? `?${rest}` : ""}`;
  }
  return `${projectId ?? ""}/${name}${search}`;
}

export type AppVoiceAttachmentRef = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  origin?: "voice-recorder";
};

export type AppVoiceCaptureResult =
  | { kind: "text"; text: string }
  | { kind: "attachment"; attachment: AppVoiceAttachmentRef };

/** The gateway's own method for the host to say which project the person is in; never relayed for an app. */
export const APP_SESSION_CONTEXT = "apps.session.context";

/** The two looks Arc wears; the host tells the frame which, so an app follows Arc's choice and not only the browser's. */
export const APP_THEME_MODES = ["light", "dark"] as const;
export type AppThemeMode = (typeof APP_THEME_MODES)[number];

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

/**
 * What an app is told about the page it is in, the same context Arc's own UI has (Frank, 24 Nov 2026): the project the
 * person works in (the picker's, which an app follows when the person switches), the agent and the chat the page is
 * on, the signed-in person, Arc's look and the browser's language. The host sends the whole snapshot on connect and
 * on every change; an app reads it with `PlayerOne.context()` and hears changes with `PlayerOne.onContextChange`.
 */
export type AppContext = {
  projectId: string;
  /** True when the shell's project picker is on All projects (host-set only; false for pinned or pretend apps). */
  allProjects: boolean;
  /** Display name of `projectId`, or null when `allProjects` is true or the project list has not loaded yet. */
  projectName: string | null;
  agentId: string | null;
  sessionKey: string | null;
  person: { id: string; name: string } | null;
  theme: AppThemeMode;
  locale: string;
};

export type AppPortError = { code: string; message: string };

export type AppPortRequest = { t: "req"; id: string | number; method: string; params?: Record<string, unknown> };

export type AppPortMessage =
  | { t: "res"; id: string | number; ok: boolean; payload?: unknown; error?: AppPortError }
  | { t: "canOpenRes"; id: string | number; allowed: boolean }
  | { t: "voiceCaptureRes"; id: string | number; ok: boolean; result?: AppVoiceCaptureResult | null; error?: AppPortError }
  | { t: "evt"; event: string; payload: unknown; seq?: number }
  | { t: "status"; status: AppStatus }
  | { t: "theme"; mode: AppThemeMode }
  | { t: "context"; context: AppContext }
  | { t: "navigate"; entryId: string };
