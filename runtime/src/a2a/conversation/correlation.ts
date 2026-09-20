/**
 * Which of the four A2A paths a thing is on, and what this instance calls it.
 *
 * FOUR PATHS, ONE DISCRIMINANT. A conversation between two instances carries
 * four kinds of traffic and exactly one of them is conversational input:
 *
 *   initiating_request       a local actor opens or continues a conversation we
 *                            own as CLIENT; it leaves this instance
 *   return_input             a peer's message arriving into an established
 *                            context, addressed to an agent that runs HERE; the
 *                            only kind that wakes an agent
 *   run_output               an agent's own answer crossing the boundary, in
 *                            either direction: ours going out, or an imported
 *                            agent's arriving in its own chat here. It is
 *                            projected into a transcript, never submitted
 *   transcript_replication   a durable mirror row written beside one of the
 *                            above so a person can read it; it never executes
 *
 * `docs/architecture.md` requires these to be told apart by typed provenance and
 * correlation, NEVER by wording, and that is the whole reason this vocabulary
 * exists: `isConversationalCorrelationKind` compares against a literal union, so
 * no phrasing, mention, author kind or perceived intent can move a message from
 * one path to another.
 *
 * TWO KEY GRAMMARS, BOTH GRANT-SCOPED. A peer chooses its own context, task and
 * message ids and two peers may choose the same ones. Every identifier this
 * instance stores or deduplicates on is therefore prefixed with the grant, so
 * `docs/access.md`'s "identifiers are resolved within the authorized
 * relationship, never globally by an untrusted bare ID" holds by the shape of
 * the key rather than by anyone remembering it. The grant id is ours, and a peer
 * cannot forge a collision with another grant's traffic.
 */

/** Our role in one conversation. Fixed for its life by who published the agent. */
export const A2A_CONVERSATION_ROLES = ["client", "server"] as const;

export type A2aConversationRole = (typeof A2A_CONVERSATION_ROLES)[number];

export function isA2aConversationRole(value: unknown): value is A2aConversationRole {
  return typeof value === "string" && (A2A_CONVERSATION_ROLES as readonly string[]).includes(value);
}

export const A2A_CORRELATION_KINDS = [
  "initiating_request",
  "return_input",
  "run_output",
  "transcript_replication",
] as const;

export type A2aCorrelationKind = (typeof A2A_CORRELATION_KINDS)[number];

/**
 * The one kind that is conversational input.
 *
 * Everything else is a mirror, an outbound message or a transport event, and
 * handing any of them to `deliverSessionInput` is how an instance wakes itself
 * on its own output. The ingress asks this before it delivers anything.
 */
export function isConversationalCorrelationKind(kind: A2aCorrelationKind): boolean {
  return kind === "return_input";
}

export type A2aCorrelation = {
  kind: A2aCorrelationKind;
  /** 01's grant identity. Ours, never the peer's. */
  grantId: string;
  /** The context id as the PEER spells it. */
  peerContextId: string;
  /** The message id as the peer spells it, or ours for an outbound message. */
  messageId: string;
  /** Present when this traffic belongs to a task. */
  peerTaskId?: string;
};

/**
 * The longest an id read off the wire may be.
 *
 * There was no bound at all, and a context or task id becomes a durable
 * PRIMARY KEY here: within the route's 256 KiB body cap a peer could make a
 * quarter-megabyte key, and a matching conversation row and chat with it. A
 * uuid is 36 characters and every id this protocol has ever carried is a uuid
 * or shorter, so 256 is generous by a factor of seven and still bounded.
 */
export const A2A_MAX_KEY_SEGMENT_CHARS = 256;

/**
 * May this string be part of a key?
 *
 * Asked BEFORE building one, by any caller reading ids off the wire. A control
 * character would make one durable identity readable as two, an empty segment
 * makes a key that names nothing, and an unbounded one makes a database key out
 * of whatever fits in a request body; all three arrive from a peer, so a caller
 * that can refuse should refuse rather than let the builder throw at it.
 */
export function isKeyableSegment(value: string | null | undefined): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= A2A_MAX_KEY_SEGMENT_CHARS && !/[\p{Cc}]/u.test(trimmed);
}

function requireSegment(name: string, value: string): string {
  if (!isKeyableSegment(value)) {
    throw new Error(`a2a correlation: ${name} must not be empty or contain a control character`);
  }
  return value.trim();
}

/**
 * The primary key of one conversation row: `<grantId>:<peerContextId>`.
 *
 * A colon inside a peer's own context id does not make the key ambiguous: the
 * grant id is a UUID with no colon in it, and the key is only ever split at its
 * FIRST colon.
 */
export function a2aContextKey(grantId: string, peerContextId: string): string {
  return `${requireSegment("grantId", grantId)}:${requireSegment("peerContextId", peerContextId)}`;
}

export function parseA2aContextKey(contextKey: string): { grantId: string; peerContextId: string } | null {
  const separator = contextKey.indexOf(":");
  if (separator <= 0 || separator === contextKey.length - 1) {
    return null;
  }
  return { grantId: contextKey.slice(0, separator), peerContextId: contextKey.slice(separator + 1) };
}

/** The primary key of one task row: `<grantId>:<peerTaskId>`. */
export function a2aTaskKey(grantId: string, peerTaskId: string): string {
  return `${requireSegment("grantId", grantId)}:${requireSegment("peerTaskId", peerTaskId)}`;
}

/**
 * Encode a peer-chosen segment so a colon inside it cannot move the boundary.
 *
 * Percent-encoding rather than a rarer delimiter: a rarer delimiter is still a
 * character the peer may send, so it only moves the collision somewhere less
 * likely to be found. `encodeURIComponent` escapes `:` and `%` and is
 * reversible, so the key stays readable in a log and stays one-to-one with the
 * pair it names.
 */
function keySegment(name: string, value: string): string {
  return encodeURIComponent(requireSegment(name, value));
}

/**
 * The idempotency key for one correlated message.
 *
 * `a2a:<kind>:<grantId>:<contextId>:<messageId>`, with the two peer-chosen
 * segments percent-encoded. The KIND is in the key so the four paths can never
 * collide on one message id: a run_output mirror and a return_input for the
 * same message are two different durable facts, and a key that merged them
 * would silently drop one. The grant is in it so two reciprocal grants that
 * both choose message id "1" stay separate.
 *
 * THE ENCODING IS NOT DECORATION. Joining two peer segments on a colon makes
 * one key for two pairs: under one grant, context "a" with message "b:c" and
 * context "a:b" with message "c" both spell `...:a:b:c`. The grant is ours and
 * has no colon in it, so this was never a way across a grant boundary -- it is
 * a peer colliding with ITSELF across two of its own conversations, and where
 * those share a local chat the second message is deduplicated away as a retry
 * of the first and never reaches the agent.
 *
 * Inbound, this is what the session-input queue's `UNIQUE (session_key,
 * idempotency_key)` deduplicates on, which is why a transport retry of one
 * delivered message wakes the agent once. There is deliberately no A2A message
 * table: the queue's dedup already survives a restart, and a second copy of that
 * guarantee would be the weaker one.
 */
export function a2aCorrelationKey(correlation: A2aCorrelation): string {
  return [
    "a2a",
    correlation.kind,
    requireSegment("grantId", correlation.grantId),
    keySegment("peerContextId", correlation.peerContextId),
    keySegment("messageId", correlation.messageId),
  ].join(":");
}

/** The conversation row this correlation belongs to. */
export function correlationContextKey(correlation: A2aCorrelation): string {
  return a2aContextKey(correlation.grantId, correlation.peerContextId);
}

/** The task row this correlation belongs to, or null when it belongs to none. */
export function correlationTaskKey(correlation: A2aCorrelation): string | null {
  return correlation.peerTaskId ? a2aTaskKey(correlation.grantId, correlation.peerTaskId) : null;
}
