import { newChatPathForSelection } from "./sidebar-agent-scope";

export type ChatRoute =
  | { kind: "outside" }
  | { kind: "newChat"; agentId: string | null }
  | { kind: "session"; sessionKey: string };

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Parses the raw location pathname so encoded slashes remain inside the URL
 * segment that owns them. React Router matches route names case-insensitively;
 * the `agent` session marker remains exact because it is splat data.
 */
export function parseChatRoute(pathname: string): ChatRoute {
  if (pathname === "/") return { kind: "newChat", agentId: null };

  // The side panel is a second base for the same chats, so one parser answers
  // for both and the chat page needs no idea which one it is on.
  //
  // Only the panel's CHAT routes are chat routes. `/rider` and
  // `/rider/<agentId>` are the panel's own chat LIST, with no chat open: the
  // chat page is not rendered there, and calling them blank-chat routes would
  // hand them the site's rule that a blank chat drops out of All projects --
  // which is the panel's default scope.
  const rider = parseRiderRoute(pathname);
  if (rider) {
    if (rider.kind === "session") return { kind: "session", sessionKey: rider.sessionKey };
    if (rider.kind === "newChat") return { kind: "newChat", agentId: rider.agentId };
    return { kind: "outside" };
  }

  const [rawSection, ...rawChatSegments] = pathname
    .split("/")
    .filter(Boolean);
  if (decodePathSegment(rawSection ?? "").toLowerCase() !== "chat") {
    return { kind: "outside" };
  }

  const chatSegments = rawChatSegments.map(decodePathSegment);
  if (chatSegments[0] === "agent" && chatSegments.length >= 3) {
    return { kind: "session", sessionKey: chatSegments.join(":") };
  }

  return {
    kind: "newChat",
    agentId: chatSegments.length === 1 ? chatSegments[0] : null,
  };
}

/**
 * A chat-surface path shows a blank chat unless its /chat/* splat is a
 * persisted session: `agent/<id>/aa/<uuid>` (Index's disambiguation rule).
 */
export function isNewChatPath(pathname: string): boolean {
  return parseChatRoute(pathname).kind === "newChat";
}

export function isChatSessionPath(pathname: string): boolean {
  return parseChatRoute(pathname).kind === "session";
}

export function sessionKeyFromChatPath(pathname: string): string | null {
  const route = parseChatRoute(pathname);
  return route.kind === "session" ? route.sessionKey : null;
}

/**
 * The chat route for a session key: `/chat/` plus the key's colon segments,
 * each URI-encoded, which is what parseChatRoute reads back (`agent:main:main`
 * opens at `/chat/agent/main/main`). Pages that link into a chat build the
 * path here rather than each spelling the encoding for themselves.
 */
export function chatPathForSessionKey(sessionKey: string): string {
  return `/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
}

// ---------------------------------------------------------------------------
// The desktop side panel's own base
// ---------------------------------------------------------------------------

/**
 * `/rider` -- the Easy Rider side panel, a page of its own made for the
 * desktop web view and reached nowhere else in the site's navigation
 * (planning/easy-rider/SIDEBAR.md, "The page (site lane)").
 *
 * It is a second base for the SAME chats: `/rider/<agentId>` is that agent's
 * chat list, `/rider/<agentId>/<sessionId>` is one conversation, and both read
 * back through `parseChatRoute` as the chat routes they are, so the chat page
 * renders them with no fork and no second route parser.
 */
export const RIDER_ROUTE = "/rider";

/**
 * The segment that marks a blank chat on the panel. It needs one because
 * `/rider/<agentId>` is already taken by the agent's chat LIST. A session id is
 * a uuid, so a real chat can never collide with it.
 */
export const RIDER_NEW_CHAT_SEGMENT = "new";

/**
 * The segment that marks a session key spelled out in full after it:
 * `/rider/<agentId>/key/<rest of the key>`. It exists for the keys the short
 * URL cannot carry: a two-part key such as `agent:main:flowdown-realworld-...`
 * (a named session, which is what a subagent's parent chat often is) would
 * read back from `/rider/main/flowdown-realworld-...` as
 * `agent:main:aa:flowdown-realworld-...`, so until 2026-09-13 the panel refused
 * to address it and the parent avatar above the composer sent the panel back
 * where it was (operator: "when i click the parent chat, i dont go to it, it
 * reloads where i am"). A key whose own third part is literally `key` takes
 * this form too, so it cannot be mistaken for the marker.
 */
export const RIDER_KEY_SEGMENT = "key";

/**
 * `/rider/view` -- one file, on its own, for the native viewer window
 * (SIDEBAR.md, "Previews"). The panel opens it with `window.open`, and the
 * companion's new-window rule sends this one path to a native window holding a
 * web view of just that item instead of to the default browser. Everything the
 * viewer needs travels in the query, which the shell never reads.
 *
 * It sits one segment deep, where `/rider/<agentId>` lives, so an agent whose
 * id is literally `view` is not addressable in the panel -- the same shape of
 * collision `new` already has, and neither is a real agent id.
 */
export const RIDER_VIEW_SEGMENT = "view";
export const RIDER_VIEW_ROUTE = `${RIDER_ROUTE}/${RIDER_VIEW_SEGMENT}`;

/** The agent a bare new-chat URL composes for (`/chat` and `/`, as Index reads
 *  them). Named here so the panel's inverse mapping cannot drift from it. */
const DEFAULT_CHAT_AGENT_ID = "main";

export type RiderRoute =
  /** `/rider` -- open on whatever was last open. */
  | { kind: "root" }
  /** `/rider/<agentId>` -- that agent's chats, no chat open. */
  | { kind: "agent"; agentId: string }
  /** `/rider/<agentId>/new` -- a blank chat with that agent. */
  | { kind: "newChat"; agentId: string }
  /** `/rider/<agentId>/<sessionId>` -- one conversation. */
  | { kind: "session"; agentId: string; sessionKey: string };

function riderSegments(pathname: string): string[] | null {
  const [rawSection, ...rest] = pathname.split("/").filter(Boolean);
  if (decodePathSegment(rawSection ?? "").toLowerCase() !== "rider") return null;
  return rest.map(decodePathSegment);
}

export function isRiderPath(pathname: string): boolean {
  return riderSegments(pathname) !== null;
}

/** True for the viewer window's own route and nothing else. */
export function isRiderViewPath(pathname: string): boolean {
  const segments = riderSegments(pathname);
  return segments !== null && segments.length === 1 && segments[0] === RIDER_VIEW_SEGMENT;
}

/**
 * What a `/rider` URL means, or null when the path is not the panel's.
 *
 * `<sessionId>` is the uuid half of the ordinary `agent:<id>:aa:<uuid>` key,
 * because that is the shape of every chat the panel lists and the short URL is
 * what the operator ruled. A key of any other shape spells its remaining
 * segments out in full, so the mapping round-trips both ways.
 */
export function parseRiderRoute(pathname: string): RiderRoute | null {
  const segments = riderSegments(pathname);
  if (!segments) return null;
  // The viewer window's route is under `/rider` but is not the panel: reading
  // it as an agent called "view" would have the panel open a chat list for
  // nobody.
  if (isRiderViewPath(pathname)) return null;
  const [agentId, ...rest] = segments;
  if (!agentId) return { kind: "root" };
  if (rest.length === 0) return { kind: "agent", agentId };
  if (rest.length === 1 && rest[0] === RIDER_NEW_CHAT_SEGMENT) return { kind: "newChat", agentId };
  const tail = rest.length >= 2 && rest[0] === RIDER_KEY_SEGMENT
    ? rest.slice(1)
    : rest.length === 1
      ? ["aa", rest[0]]
      : rest;
  return { kind: "session", agentId, sessionKey: ["agent", agentId, ...tail].join(":") };
}

export function riderAgentPath(agentId: string): string {
  return `${RIDER_ROUTE}/${encodeURIComponent(agentId)}`;
}

export function riderNewChatPath(agentId: string | null): string {
  return `${riderAgentPath(agentId ?? DEFAULT_CHAT_AGENT_ID)}/${RIDER_NEW_CHAT_SEGMENT}`;
}

/**
 * The panel URL for a session key, or null for a key that is not an agent's
 * at all (`telegram:44120`). The ordinary `agent:<id>:aa:<uuid>` key takes the
 * short URL; a key of another shape is spelled out, and one the short spelling
 * would misread (a two-part key, or one whose third part is the marker itself)
 * goes behind `RIDER_KEY_SEGMENT`. Every agent key round-trips.
 */
export function riderPathForSessionKey(sessionKey: string): string | null {
  const [marker, agentId, ...tail] = sessionKey.split(":");
  if (marker !== "agent" || !agentId || tail.length === 0) return null;
  const short = tail.length === 2 && tail[0] === "aa" && tail[1] !== RIDER_NEW_CHAT_SEGMENT;
  const spelledOut = tail.length === 1 || tail[0] === RIDER_KEY_SEGMENT;
  const rest = short ? [tail[1]] : spelledOut ? [RIDER_KEY_SEGMENT, ...tail] : tail;
  return `${riderAgentPath(agentId)}/${rest.map(encodeURIComponent).join("/")}`;
}

/**
 * The same chat, on the panel's base. This is what keeps the panel's web view
 * on its one allowed destination (SIDEBAR.md, "Navigation policy"): the chat
 * page rewrites its own URL as you use it, and every one of those rewrites
 * goes through `withPresentationSearch`, which rebases it here.
 *
 * A path already under `/rider` is left exactly as it is -- the agent's list
 * route would otherwise be rewritten into its new-chat route.
 */
export function riderPathForChatPath(pathname: string): string | null {
  if (isRiderPath(pathname)) return pathname;
  const route = parseChatRoute(pathname);
  if (route.kind === "outside") return null;
  if (route.kind === "session") return riderPathForSessionKey(route.sessionKey);
  return riderNewChatPath(route.agentId);
}

/** The ordinary site path for what the panel has open -- no presentation flag,
 *  which is what "Open in browser" hands the companion. */
export function chatPathForRiderRoute(route: RiderRoute): string {
  if (route.kind === "session") return chatPathForSessionKey(route.sessionKey);
  return newChatPathForSelection(route.kind === "root" ? null : route.agentId);
}

/** The absolute URL "Open in browser" opens, against this document's origin. */
export function browserUrlForRiderRoute(origin: string, route: RiderRoute): string {
  return `${origin.replace(/\/+$/, "")}${chatPathForRiderRoute(route)}`;
}
