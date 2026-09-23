/**
 * Why a join was refused, in one vocabulary both sides of it share.
 *
 * THE HOST'S FIVE ride the wire as the refusal's token
 * (`transport/refusals.ts`), so the joining side can tell its person which one
 * it was rather than "that did not work". Three causes collapse onto
 * `join_invalid` on purpose: an unknown token, a token for another agent, and a
 * join that is not a first message are all "this link is not one for you",
 * and saying which would tell a holder of somebody else's link that it exists.
 * The other four are said as they are, because only an installation holding a
 * grant for THIS agent and THIS link's token can reach them, and it is owed the
 * reason: an expired link wants a new one, a used-up one wants a word with the
 * host, and a room that has gone wants nothing.
 *
 * THE JOINING SIDE'S OWN are decided before anything leaves, or after an
 * answer that settled nothing.
 */

/** What a host answers. The detail behind each is its log line, never the reply. */
export const A2A_CHAT_JOIN_HOST_REFUSALS = [
  /** Not a link for this installation: unknown, for another agent, or not on a new conversation. */
  "join_invalid",
  /** The host's operator took the invite back. */
  "join_revoked",
  "join_expired",
  /** It admitted as many joins as it was made for. */
  "join_used_up",
  /** The chat it was for is not there any more. */
  "join_chat_gone",
] as const;

export type A2aChatJoinHostRefusal = (typeof A2A_CHAT_JOIN_HOST_REFUSALS)[number];

/** What the joining side decides itself. */
export const A2A_CHAT_JOIN_LOCAL_REFUSALS = [
  /** That is not a join link. */
  "bad_join_link",
  /**
   * No agent in this installation's roster is the one the link names, on the
   * installation the link names, with a live grant. An invite never grants
   * access, so this is the end of it: the person pairs first.
   */
  "join_no_grant",
  /** The host could not be asked, or answered something that settles nothing. Nothing was joined here. */
  "join_unconfirmed",
  /** The calling chat already holds a conversation with that agent; a join is a new one. */
  "already_in_conversation",
] as const;

export type A2aChatJoinLocalRefusal = (typeof A2A_CHAT_JOIN_LOCAL_REFUSALS)[number];

export type A2aChatJoinRefusal = A2aChatJoinHostRefusal | A2aChatJoinLocalRefusal;

const HOST_REFUSALS: ReadonlySet<string> = new Set(A2A_CHAT_JOIN_HOST_REFUSALS);

export function isA2aChatJoinHostRefusal(value: unknown): value is A2aChatJoinHostRefusal {
  return typeof value === "string" && HOST_REFUSALS.has(value);
}

/**
 * The host's token inside a transport refusal's detail, or undefined.
 *
 * The client reports a peer's structured refusal as `<ErrorName>: <token>`
 * (`transport/client.ts`), and the token is ours, so it is looked up whole in
 * the closed list rather than trusted as whatever the peer wrote.
 */
export function a2aChatJoinHostRefusalIn(detail: string | undefined): A2aChatJoinHostRefusal | undefined {
  for (const word of (detail ?? "").split(/[^a-z_]+/)) {
    if (isA2aChatJoinHostRefusal(word)) {
      return word;
    }
  }
  return undefined;
}
