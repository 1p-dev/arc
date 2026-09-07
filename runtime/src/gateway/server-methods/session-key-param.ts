/**
 * The name a chat's session key goes by on the wire.
 *
 * The 0.3.201 shakedown's N10: `session_index.delete` answers "sessionKey is
 * required" to a call passing `key`, while `trash.move` takes `key` -- and
 * `session_index.delete`'s own refusal text sends the caller straight to
 * `trash.move ... {type:"chat", key, sessionId}`. Two verbs, one call apart,
 * naming the same string two different ways, with the first one telling you to
 * switch. Both work; neither accepts the other's spelling.
 *
 * Renaming either is a breaking change to a shipped RPC (the UI, the agent
 * tools and the operator CLI all name one or the other), so instead each verb
 * keeps its own PRIMARY name and accepts the sibling's as an alias:
 *
 * - `session_index.*` is primarily `sessionKey`. It is a session-index verb,
 *   its rows are keyed by `sessionKey`, and every sibling verb (`archive`,
 *   `setProject`, `pin`) has always taken that name.
 * - `trash.*` is primarily `key`. Trash is entity-type-agnostic by design --
 *   `{type, key}` addresses a row of any type, and chat is only the first --
 *   so the generic name is the one that survives a second entity type.
 *
 * The primary is what the refusals name and what documentation should quote;
 * the alias exists so a caller that followed the other verb's advice is
 * answered rather than corrected.
 *
 * Read through this one function so the two spellings cannot drift apart again,
 * and so the reserved-Engram guard (`reserved-engram-session.ts`) sees the same
 * pair the handlers do -- a guard that reads one name while a handler accepts
 * two is a mutation that walks past the read-only policy.
 */

export type SessionKeyParamName = "sessionKey" | "key";

/** The two spellings, primary first for each verb family. */
export const SESSION_KEY_PARAM_NAMES: Readonly<Record<SessionKeyParamName, readonly SessionKeyParamName[]>> = {
  sessionKey: ["sessionKey", "key"],
  key: ["key", "sessionKey"],
};

/**
 * The session key a request carries, whichever of the two names it used.
 *
 * Returns the raw value, unfolded and untrimmed, because each caller's own
 * reader owns what it does with it: `session_index.*` folds through
 * `normalizeSessionKey` and rejects an empty segment, `trash.*` trims. Only the
 * NAME is canonicalised here.
 *
 * A usable string wins whichever name carried it, because a caller that sent a
 * real key under one name and rubbish under the other meant the real one. When
 * neither name carries a usable string, the first value that was PRESENT comes
 * back, so the refusal quotes what the caller actually sent instead of
 * answering "you sent nothing" to a call that sent something.
 */
export function readSessionKeyParam(params: unknown, primary: SessionKeyParamName): unknown {
  if (!params || typeof params !== "object") {
    return undefined;
  }
  const row = params as Record<string, unknown>;
  let firstDefined: unknown;
  for (const name of SESSION_KEY_PARAM_NAMES[primary]) {
    const value = row[name];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
    if (firstDefined === undefined && value !== undefined) {
      firstDefined = value;
    }
  }
  return firstDefined;
}
