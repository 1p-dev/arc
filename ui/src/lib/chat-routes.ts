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
