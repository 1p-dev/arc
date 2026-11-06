/**
 * A chat invite's link: the share link, `<origin>/__a2a__/join/<token>`, with
 * the host agent's id as its one parameter, `?agent=<hostAgentId>`
 * (private-repo/1p/plans/shared-documents/ D1, A34, lanes/fold.md F3). A chat invite is a
 * share of kind `chat`, so its link has the one shape every share link has,
 * read by core's one reader (`parseShareLink`, which refuses an `http:`
 * origin outside the two-instance test mode, finding 22).
 *
 * WHAT EACH PART IS FOR. The origin and the agent id are ROUTING on the
 * joining side and nothing more: they pick which of its own imported agents,
 * and so which of its own signed grants, the token is sent over. The token is
 * the invitation. The owner never reads the agent id; its join route answers
 * the link with the same neutral body as any other token.
 *
 * WHY A LINK CANNOT LEAD ANYWHERE UNINTENDED (the question
 * `private-repo/1p/plans/a2a-agent-sharing/details/pairing-security-proofs.md` asks of every link).
 * Nothing is ever fetched from, or sent to, the address in the link. The
 * joining side looks for an import it ALREADY holds whose origin and agent are
 * exactly the link's, and sends the token only over that import's existing
 * signed grant, to the address its person approved at pairing. A link naming
 * anywhere else matches no import and is refused before anything leaves; a
 * link naming a real connection with a made-up token reaches that connection
 * and is refused there. Either way the link grants nothing: the host admits a
 * join only on a live grant of the same publication the invite was made for.
 */

import { SHARE_LINK_AGENT_PARAM, shareLinkUrl } from "../../sharing/link.js";

/** The link an operator sends: core's share link, carrying the host agent by its parameter's own name. */
export function a2aChatShareUrl(params: { origin: string; token: string; hostAgentId: string }): string {
  const url = new URL(shareLinkUrl(params.origin, params.token));
  url.searchParams.set(SHARE_LINK_AGENT_PARAM, params.hostAgentId);
  return url.toString();
}

/** An agent id fit to route by: one line, no path or query characters, no control bytes. */
export function isA2aChatHostAgentId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && /^[^\s/?#\\\p{Cc}]+$/u.test(value);
}
