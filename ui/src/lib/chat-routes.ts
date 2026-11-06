import { LEGACY_SIDEKICK_ROUTE } from "../../../runtime/src/canon/legacy-names.js";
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
  // Only the panel's CHAT routes are chat routes. `/sidekick` and
  // `/sidekick/<agentId>` are the panel's own chat LIST, with no chat open: the
  // chat page is not rendered there, and calling them blank-chat routes would
  // hand them the site's rule that a blank chat drops out of All projects --
  // which is the panel's default scope.
  const sidekick = parseSidekickRoute(pathname);
  if (sidekick) {
    if (sidekick.kind === "session") return { kind: "session", sessionKey: sidekick.sessionKey };
    if (sidekick.kind === "newChat") return { kind: "newChat", agentId: sidekick.agentId };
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
 * `/sidekick` -- the Sidekick side panel, a page of its own made for the
 * desktop web view and reached nowhere else in the site's navigation
 * (private-repo/1p/plans/sidekick/sections/24-side-panel.md, "The page (site lane)").
 *
 * It is a second base for the SAME chats: `/sidekick/<agentId>` is that agent's
 * chat list, `/sidekick/<agentId>/<sessionId>` is one conversation, and both read
 * back through `parseChatRoute` as the chat routes they are, so the chat page
 * renders them with no fork and no second route parser.
 */
export const SIDEKICK_ROUTE = "/sidekick";

/**
 * The segment that marks a blank chat on the panel. It needs one because
 * `/sidekick/<agentId>` is already taken by the agent's chat LIST. A session id is
 * a uuid, so a real chat can never collide with it.
 */
export const SIDEKICK_NEW_CHAT_SEGMENT = "new";

/**
 * The segment that marks a session key spelled out in full after it:
 * `/sidekick/<agentId>/key/<rest of the key>`. It exists for the keys the short
 * URL cannot carry: a two-part key such as `agent:main:flowdown-realworld-...`
 * (a named session, which is what a subagent's parent chat often is) would
 * read back from `/sidekick/main/flowdown-realworld-...` as
 * `agent:main:aa:flowdown-realworld-...`, so until 2026-09-13 the panel refused
 * to address it and the parent avatar above the composer sent the panel back
 * where it was (operator: "when i click the parent chat, i dont go to it, it
 * reloads where i am"). A key whose own third part is literally `key` takes
 * this form too, so it cannot be mistaken for the marker.
 */
export const SIDEKICK_KEY_SEGMENT = "key";

/**
 * `/sidekick/view` -- one file, on its own, for the native viewer window
 * (SIDEBAR.md, "Previews"). The panel opens it with `window.open`, and the
 * companion's new-window rule sends this one path to a native window holding a
 * web view of just that item instead of to the default browser. Everything the
 * viewer needs travels in the query, which the shell never reads.
 *
 * It sits one segment deep, where `/sidekick/<agentId>` lives, so an agent whose
 * id is literally `view` is not addressable in the panel -- the same shape of
 * collision `new` already has, and neither is a real agent id.
 */
export const SIDEKICK_VIEW_SEGMENT = "view";
export const SIDEKICK_VIEW_ROUTE = `${SIDEKICK_ROUTE}/${SIDEKICK_VIEW_SEGMENT}`;

/**
 * The panel's base and viewer as an Easy Rider build loads them
 * (runtime/src/canon/legacy-names.ts, operator ruling 45). That build is still
 * installed while Sidekick waits for its signing keys, so both are aliases of
 * the routes above and read back exactly as they do. A panel such a build
 * hosts also stays on this base (`sidekickBaseForSearch` in presentation.ts):
 * the build keeps its panel on its own path and hands any other to the browser.
 */
export { LEGACY_SIDEKICK_ROUTE };
export const LEGACY_SIDEKICK_VIEW_ROUTE = `${LEGACY_SIDEKICK_ROUTE}/${SIDEKICK_VIEW_SEGMENT}`;

/** The first segment of each base, lower-cased, as `sidekickSegments` compares it. */
const SIDEKICK_SECTIONS: readonly string[] = [SIDEKICK_ROUTE.slice(1), LEGACY_SIDEKICK_ROUTE.slice(1)];

/** The agent a bare new-chat URL composes for (`/chat` and `/`, as Index reads
 *  them). Named here so the panel's inverse mapping cannot drift from it. */
const DEFAULT_CHAT_AGENT_ID = "main";

export type SidekickRoute =
  /** `/sidekick` -- open on whatever was last open. */
  | { kind: "root" }
  /** `/sidekick/<agentId>` -- that agent's chats, no chat open. */
  | { kind: "agent"; agentId: string }
  /** `/sidekick/<agentId>/new` -- a blank chat with that agent. */
  | { kind: "newChat"; agentId: string }
  /** `/sidekick/<agentId>/<sessionId>` -- one conversation. */
  | { kind: "session"; agentId: string; sessionKey: string };

function sidekickSegments(pathname: string): string[] | null {
  const [rawSection, ...rest] = pathname.split("/").filter(Boolean);
  if (!SIDEKICK_SECTIONS.includes(decodePathSegment(rawSection ?? "").toLowerCase())) return null;
  return rest.map(decodePathSegment);
}

/**
 * `path` on the panel base `base` (`SIDEKICK_ROUTE` or `LEGACY_SIDEKICK_ROUTE`):
 * a path under either base has its first segment swapped, and anything else
 * comes back as it is.
 */
export function sidekickPathOnBase(path: string, base: string): string {
  if (!isSidekickPath(path)) return path;
  const first = /^\/*[^/?#]*/.exec(path)?.[0] ?? "";
  return `${base}${path.slice(first.length)}`;
}

export function isSidekickPath(pathname: string): boolean {
  return sidekickSegments(pathname) !== null;
}

/** True for the viewer window's own route and nothing else. */
export function isSidekickViewPath(pathname: string): boolean {
  const segments = sidekickSegments(pathname);
  return segments !== null && segments.length === 1 && segments[0] === SIDEKICK_VIEW_SEGMENT;
}

/**
 * What a `/sidekick` URL means, or null when the path is not the panel's.
 *
 * `<sessionId>` is the uuid half of the ordinary `agent:<id>:aa:<uuid>` key,
 * because that is the shape of every chat the panel lists and the short URL is
 * what the operator ruled. A key of any other shape spells its remaining
 * segments out in full, so the mapping round-trips both ways.
 */
export function parseSidekickRoute(pathname: string): SidekickRoute | null {
  const segments = sidekickSegments(pathname);
  if (!segments) return null;
  // The viewer window's route is under `/sidekick` but is not the panel: reading
  // it as an agent called "view" would have the panel open a chat list for
  // nobody.
  if (isSidekickViewPath(pathname)) return null;
  const [agentId, ...rest] = segments;
  if (!agentId) return { kind: "root" };
  if (rest.length === 0) return { kind: "agent", agentId };
  if (rest.length === 1 && rest[0] === SIDEKICK_NEW_CHAT_SEGMENT) return { kind: "newChat", agentId };
  const tail = rest.length >= 2 && rest[0] === SIDEKICK_KEY_SEGMENT
    ? rest.slice(1)
    : rest.length === 1
      ? ["aa", rest[0]]
      : rest;
  return { kind: "session", agentId, sessionKey: ["agent", agentId, ...tail].join(":") };
}

export function sidekickAgentPath(agentId: string): string {
  return `${SIDEKICK_ROUTE}/${encodeURIComponent(agentId)}`;
}

export function sidekickNewChatPath(agentId: string | null): string {
  return `${sidekickAgentPath(agentId ?? DEFAULT_CHAT_AGENT_ID)}/${SIDEKICK_NEW_CHAT_SEGMENT}`;
}

/**
 * The panel URL for a session key, or null for a key that is not an agent's
 * at all (`telegram:44120`). The ordinary `agent:<id>:aa:<uuid>` key takes the
 * short URL; a key of another shape is spelled out, and one the short spelling
 * would misread (a two-part key, or one whose third part is the marker itself)
 * goes behind `SIDEKICK_KEY_SEGMENT`. Every agent key round-trips.
 */
export function sidekickPathForSessionKey(sessionKey: string): string | null {
  const [marker, agentId, ...tail] = sessionKey.split(":");
  if (marker !== "agent" || !agentId || tail.length === 0) return null;
  const short = tail.length === 2 && tail[0] === "aa" && tail[1] !== SIDEKICK_NEW_CHAT_SEGMENT;
  const spelledOut = tail.length === 1 || tail[0] === SIDEKICK_KEY_SEGMENT;
  const rest = short ? [tail[1]] : spelledOut ? [SIDEKICK_KEY_SEGMENT, ...tail] : tail;
  return `${sidekickAgentPath(agentId)}/${rest.map(encodeURIComponent).join("/")}`;
}

/**
 * The same chat, on the panel's base. This is what keeps the panel's web view
 * on its one allowed destination (SIDEBAR.md, "Navigation policy"): the chat
 * page rewrites its own URL as you use it, and every one of those rewrites
 * goes through `withPresentationSearch`, which rebases it here.
 *
 * A path already under `/sidekick` is left exactly as it is -- the agent's list
 * route would otherwise be rewritten into its new-chat route.
 */
export function sidekickPathForChatPath(pathname: string): string | null {
  if (isSidekickPath(pathname)) return pathname;
  const route = parseChatRoute(pathname);
  if (route.kind === "outside") return null;
  if (route.kind === "session") return sidekickPathForSessionKey(route.sessionKey);
  return sidekickNewChatPath(route.agentId);
}

/** The ordinary site path for what the panel has open -- no presentation flag,
 *  which is what "Open in browser" hands the companion. */
export function chatPathForSidekickRoute(route: SidekickRoute): string {
  if (route.kind === "session") return chatPathForSessionKey(route.sessionKey);
  return newChatPathForSelection(route.kind === "root" ? null : route.agentId);
}

/** The absolute URL "Open in browser" opens, against this document's origin. */
export function browserUrlForSidekickRoute(origin: string, route: SidekickRoute): string {
  return `${origin.replace(/\/+$/, "")}${chatPathForSidekickRoute(route)}`;
}
