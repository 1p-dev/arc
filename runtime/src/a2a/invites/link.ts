/**
 * The join link: `<origin>/__a2a__/join/<hostAgentId>/<token>`.
 *
 * WHAT EACH PART IS FOR. The origin and the agent id are ROUTING on the
 * joining side and nothing more: they pick which of its own imported agents,
 * and so which of its own signed grants, the token is sent over. The token is
 * the invitation. The agent id is no secret to the reader of this link, who
 * already holds a grant for that agent and posts JSON-RPC at a URL that names
 * it (`a2aProtocolUrl`).
 *
 * WHY A LINK CANNOT LEAD ANYWHERE UNINTENDED (the question
 * `planning/a2a-agent-sharing/docs/pairing-security.md` asks of every link).
 * Nothing is ever fetched from, or sent to, the address in a join link. The
 * joining side looks for an import it ALREADY holds whose origin and agent are
 * exactly the link's, and sends the token only over that import's existing
 * signed grant, to the address its person approved at pairing. A link naming
 * anywhere else matches no import and is refused before anything leaves; a
 * link naming a real connection with a made-up token reaches that connection
 * and is refused there. Either way the link grants nothing: the host admits a
 * join only on a live grant of the same publication the invite was made for.
 *
 * Nothing serves the path. It is an address to paste into Player One, in the shape
 * of the share link so a person recognises it, and a browser that opens it
 * gets the route's ordinary unknown-path answer.
 */

import { A2A_HTTP_ROUTE_PREFIX } from "../pairing/peer-client.js";

/** The path segment a join link lives under. */
export const A2A_JOIN_ROUTE_SEGMENT = "join";

export type A2aChatJoinLink = {
  /** `https://host[:port]`, normalised the way a share link's is. */
  origin: string;
  /** The published agent's id on the host. Routing, not a secret. */
  hostAgentId: string;
  /** The invitation. A secret: never logged, never stored on this side. */
  token: string;
};

/** The link an operator sends. */
export function a2aChatJoinUrl(params: { origin: string; hostAgentId: string; token: string }): string {
  return (
    `${params.origin}${A2A_HTTP_ROUTE_PREFIX}/${A2A_JOIN_ROUTE_SEGMENT}/` +
    `${encodeURIComponent(params.hostAgentId)}/${encodeURIComponent(params.token)}`
  );
}

/**
 * Read a pasted join link back into its three parts, or null.
 *
 * Tolerant of what a person pastes (whitespace, a trailing slash, a query) and
 * strict about the rest, like `parseA2aShareUrl`: a malformed percent escape is
 * a bad link rather than a throw, and a link missing a part is not guessed at.
 */
export function parseA2aChatJoinUrl(raw: string): A2aChatJoinLink | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const marker = segments.indexOf(A2A_HTTP_ROUTE_PREFIX.replaceAll("/", ""));
  if (marker < 0 || segments[marker + 1] !== A2A_JOIN_ROUTE_SEGMENT) {
    return null;
  }
  const agentSegment = segments[marker + 2];
  const tokenSegment = segments[marker + 3];
  if (!agentSegment || !tokenSegment || segments.length > marker + 4) {
    return null;
  }
  let hostAgentId: string;
  let token: string;
  try {
    hostAgentId = decodeURIComponent(agentSegment);
    token = decodeURIComponent(tokenSegment);
  } catch {
    return null;
  }
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  const port = url.port && url.port !== defaultPort ? `:${url.port}` : "";
  return {
    origin: `${url.protocol}//${url.hostname.toLowerCase().replace(/\.$/, "")}${port}`,
    hostAgentId,
    token,
  };
}
