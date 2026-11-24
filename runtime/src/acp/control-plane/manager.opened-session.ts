/**
 * A harness session's id, stored the moment its turn opens it (`AcpRuntimeTurnInput.onSessionOpened`), before the
 * prompt that starts its conversation. A session opens inside its first turn, and the post-turn status reconcile came
 * too late for a turn the gateway cut: mai, 24 Nov 2026, three harnesses restarted in their first turn had no id to
 * resume and came back on a new conversation without their brief. Pure.
 *
 * The id is the backend client's own answer at `session/new` or a resume, passed by the runtime; nothing a harness says
 * reaches it, so a harness cannot point its chat at another session's conversation.
 */

import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { identityEquals, mergeSessionIdentity, resolveSessionIdentityFromMeta } from "../runtime/session-identity.js";

/** The meta with `sessionId` as its resolved identity, or undefined when it already says so (nothing to write). */
export function metaWithOpenedSession(params: {
  current: SessionAcpMeta | undefined;
  sessionId: string;
  now: number;
}): SessionAcpMeta | undefined {
  const sessionId = params.sessionId.trim();
  if (!params.current || !sessionId) {
    return undefined;
  }
  const currentIdentity = resolveSessionIdentityFromMeta(params.current);
  const identity = mergeSessionIdentity({
    current: currentIdentity,
    incoming: {
      state: "resolved",
      acpxSessionId: sessionId,
      agentSessionId: sessionId,
      source: "status",
      lastUpdatedAt: params.now,
    },
    now: params.now,
  });
  if (!identity || identityEquals(currentIdentity, identity)) {
    return undefined;
  }
  return { ...params.current, identity };
}
