/**
 * A harness session's id and initial current model, stored the moment its turn opens it
 * (`AcpRuntimeTurnInput.onSessionOpened`), before the prompt that starts its conversation. A session opens inside its
 * first turn, and the post-turn status reconcile came too late both for a turn the gateway cut (mai, 24 Nov 2026:
 * three harnesses restarted in their first turn had no id to resume) and for `sessions.list` reading an unpinned
 * session while its first turn was still running (T-6c1d8e2f9a47: `acp.currentModel` was absent until turn end). Pure.
 *
 * The id is the backend client's own answer at `session/new` or a resume, passed by the runtime; nothing a harness says
 * reaches it, so a harness cannot point its chat at another session's conversation.
 */

import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { identityEquals, mergeSessionIdentity, resolveSessionIdentityFromMeta } from "../runtime/session-identity.js";

/** The meta with `sessionId` as its resolved identity and `currentModel` when reported, or undefined when unchanged. */
export function metaWithOpenedSession(params: {
  current: SessionAcpMeta | undefined;
  sessionId: string;
  currentModel?: string;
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
  const reportedModel = params.currentModel?.trim() || undefined;
  const identityChanged = Boolean(identity && !identityEquals(currentIdentity, identity));
  const modelChanged = Boolean(reportedModel && reportedModel !== params.current.currentModel);
  if (!identityChanged && !modelChanged) {
    return undefined;
  }
  return {
    ...params.current,
    ...(identityChanged && identity ? { identity } : {}),
    ...(modelChanged && reportedModel ? { currentModel: reportedModel } : {}),
  };
}
