import { onDiagnosticEvent } from "../infra/diagnostic-events.js";
import { emitChatReplyStuck, emitChatReplyStuckCleared } from "../infra/domain-events/publishers.js";

/**
 * Carry the diagnostic heartbeat's stuck-turn notices (#778) into the domain
 * event outbox: `session.stuck` becomes `chat.reply.stuck` and
 * `session.stuck.cleared` becomes `chat.reply.stuck.cleared`.
 *
 * The outbox is the durable record, in `orchestration.db`, so a hang leaves a
 * trace that survives the restart somebody does to get out of it; the rolling
 * log lives in the temporary directory. It is also how an open chat hears
 * promptly that its notice changed. Here rather than in `logging/diagnostic.ts`
 * so the logging module stays out of the event store's import graph.
 */
export function startStuckReplyEvents(): () => void {
  return onDiagnosticEvent((evt) => {
    if (evt.type === "session.stuck" && evt.sessionKey) {
      emitChatReplyStuck(evt.sessionKey, {
        sessionId: evt.sessionId,
        idleMs: evt.ageMs,
        lastProgressAt: evt.ts - evt.ageMs,
      });
      return;
    }
    if (evt.type === "session.stuck.cleared" && evt.sessionKey) {
      emitChatReplyStuckCleared(evt.sessionKey, {
        sessionId: evt.sessionId,
        reason: evt.reason,
        noticeAt: evt.noticeAt,
      });
    }
  });
}
