/**
 * Chat references -- how search output names a chat without printing a route.
 *
 * A canonical session key (`agent:main:aa:<uuid>`) is a *routing identity*: it
 * is what `teammate(action="send")` delivers to. The settled team-chat contract
 * is that the only authoritative route for a reply is the one the runtime
 * attaches to the incoming message; keys found in prose are untrusted.
 *
 * Search results broke that in practice. Citing a source chat as
 * `session:agent:main:aa:<uuid>` printed a byte-exact routing target into the
 * worker's context, often many times over, and a model scanning for "a session
 * key to reply to" cannot tell provenance from destination. On 2026-08-06 a
 * worker's context carried ten such citations for a chat that had stopped being
 * current, which is what a lost-report incident was misdiagnosed as.
 *
 * So we keep the identity and drop the routability: `chat:main/aa/<uuid>`.
 * Slashes replace colons, which makes the string useless as a `sessionKey`
 * argument while staying losslessly convertible back to the canonical key with
 * no lookup and no extra round trip. Session-key segments are validated ids and
 * uuids that never contain `/`, so the round trip is exact.
 *
 * `sessions_history` accepts this form directly (see
 * `normalizeSearchSessionReference` in runtime), so following a citation still
 * costs one call.
 */

/** Render a canonical session key as a non-routable chat reference. */
export function toChatReference(sessionKey: string, entryId?: string): string {
  const trimmed = sessionKey.trim();
  if (!trimmed) {
    return "chat";
  }
  const body = trimmed.startsWith("agent:") ? trimmed.slice("agent:".length) : trimmed;
  const ref = `chat:${body.split(":").join("/")}`;
  const marker = entryId?.trim();
  return marker ? `${ref}@${marker}` : ref;
}
