/**
 * Every way a public link can say no, and every way the road to it can fail.
 *
 * The server's words are copied here from the runtime's own tables, never
 * invented, and `test/runtime-parity.test.ts` reads those tables and fails when
 * the two drift:
 *
 *   - the LIMITS (`runtime/src/a2a/open/limits.ts`, `A2A_OPEN_VISITOR_REFUSALS`)
 *     arrive as an ordinary agent message whose `metadata.reason` names the
 *     limit. The message text is what the operator wrote for their visitors
 *     (for their own two limits), or the server's own sentence, so it is kept
 *     as `notice` for a person. A message that was too long, or that repeated
 *     an id already used in the conversation, is refused the same way.
 *   - the DOOR (`runtime/src/a2a/http/open-route.ts`, `A2A_OPEN_ROUTE_REFUSALS`)
 *     answers with an HTTP status and `{ "error": "<word>" }`. A link that was
 *     suspended, rotated, closed or never existed gets ONE word on purpose
 *     (`unknown_open_publication`), so a client cannot tell them apart either.
 *   - the PROTOCOL: an unknown or ended conversation is A2A's `TASK_NOT_FOUND`,
 *     the same answer for every cause (the server must not say which).
 *
 * The rest are this client's own: the network, a status nothing above
 * explains, a card or a response it cannot read.
 */

/** Limits the link answers as a message. `runtime/src/a2a/open/limits.ts`. */
export const LIMIT_REFUSAL_CODES = [
  "conversation_turn_limit",
  "daily_allowance",
  "too_many_messages",
  "too_many_streams",
  /** Too many conversations started from this network in the last hour. */
  "too_many_conversations",
  /** The message is over the link's size for one message, about 30 KB of text. */
  "message_too_large",
  /** A message with this id was already sent in this conversation. This client makes a new id for every message. */
  "duplicate_message",
] as const;
export type LimitRefusalCode = (typeof LIMIT_REFUSAL_CODES)[number];

/** Words the link's door answers with, beside an HTTP status. `runtime/src/a2a/http/open-route.ts`. */
export const DOOR_REFUSAL_CODES = [
  "unknown_open_publication",
  "method_not_allowed",
  "body_too_large",
  "malformed_body",
  "not_implemented",
  "wrong_origin",
] as const;
export type DoorRefusalCode = (typeof DOOR_REFUSAL_CODES)[number];

export type PlayerOneAgentErrorCode =
  | LimitRefusalCode
  | DoorRefusalCode
  /** A2A `TASK_NOT_FOUND`: the conversation or task this client named is not there for it. */
  | "task_not_found"
  /** The server's word when a stream fails for a reason it will not name. */
  | "stream_failed"
  /** Any other A2A error; `reason` carries A2A's own name for it. */
  | "protocol_error"
  /** The link could not be reached at all. */
  | "network"
  /** A status the link's own words do not explain, such as a proxy's 502. */
  | "http_error"
  /** The link's card is not one this client can talk to. */
  | "invalid_card"
  /** An answer this client cannot read. */
  | "invalid_response";

export type PlayerOneAgentErrorOptions = {
  cause?: unknown;
  /** The HTTP status, when there was one. */
  status?: number;
  /** For a limit: the words the link gave, to show a person. */
  notice?: string;
  /** For `protocol_error`: A2A's reason, such as `UNSUPPORTED_OPERATION`. */
  reason?: string;
};

export class PlayerOneAgentError extends Error {
  readonly code: PlayerOneAgentErrorCode;
  readonly status?: number;
  readonly notice?: string;
  readonly reason?: string;

  constructor(code: PlayerOneAgentErrorCode, message: string, options: PlayerOneAgentErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.notice !== undefined) this.notice = options.notice;
    if (options.reason !== undefined) this.reason = options.reason;
  }
}

/**
 * A limit on the link was met, or the message was refused as it stands (too
 * long, or a repeat). Nothing was taken, and the conversation is still there:
 * `notice` is what to show the person.
 */
export class LimitReachedError extends PlayerOneAgentError {
  declare readonly code: LimitRefusalCode;
  declare readonly notice: string;
}

/**
 * The link does not work: suspended, rotated, closed or never there. The
 * server gives one answer for all four, so this does too.
 */
export class LinkUnavailableError extends PlayerOneAgentError {}

/**
 * The conversation this client holds is not there for it any more. `reset()`
 * forgets it, and the next message starts a new one.
 */
export class ConversationNotFoundError extends PlayerOneAgentError {}

/** The link could not be reached, or answered with a status nothing explains. */
export class NetworkError extends PlayerOneAgentError {}

export function isLimitRefusalCode(value: unknown): value is LimitRefusalCode {
  return typeof value === "string" && (LIMIT_REFUSAL_CODES as readonly string[]).includes(value);
}

export function isDoorRefusalCode(value: unknown): value is DoorRefusalCode {
  return typeof value === "string" && (DOOR_REFUSAL_CODES as readonly string[]).includes(value);
}

/** The error for one of the door's words, with the status it came with. */
export function doorRefusal(code: DoorRefusalCode, status: number): PlayerOneAgentError {
  const message = `the link refused the request: ${code}`;
  return code === "unknown_open_publication"
    ? new LinkUnavailableError(code, "this link is not available", { status })
    : new PlayerOneAgentError(code, message, { status });
}

/** A caller's abort, which is passed through as it is rather than wrapped. */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError"
  );
}
