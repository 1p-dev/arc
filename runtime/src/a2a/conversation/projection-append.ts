/**
 * The remote agent's reply, written into the chat that agent owns.
 *
 * ONLY THE DIRECT CHAT REACHES HERE, and that is worth saying because the brief
 * for this work reads as though there were two cases. `resolveA2aInboundDisposition`
 * answers `projection` exactly when the chat's agent is an IMPORTED one, which is
 * a direct conversation with a remote agent; a teammate reply returns into a
 * LOCAL agent's chat, so it is `input` and goes to the durable queue with the
 * author on its provenance. So there is one case here: an imported agent
 * answering in its own chat, and it becomes that agent's assistant row.
 *
 * AN ASSISTANT ROW, NOT A PROMPT. Handing this to the session-input queue would
 * start a turn for an agent that executes on the other instance, whose output
 * would go straight back out as a fresh prompt -- a model call on both machines
 * per hop, reading from either transcript like a conversation. `ingress.ts`
 * carries the full account of that.
 *
 * THE CORRELATION KEY IS THE IDEMPOTENCY KEY. `transcriptHasIdempotencyKey`
 * scans the transcript rather than a cache, so a retried delivery appends once
 * even across a restart, which is exactly what a peer that did not see our
 * acknowledgement will do. It scans the transcript's last megabyte and not the
 * whole of it -- that module is explicit that it is not a uniqueness index --
 * so the guarantee is "once within the trailing megabyte", which is every
 * retry a peer makes of a recent delivery and is not a promise about a reply
 * from long ago. WHAT KEEPS THAT BOUND COMFORTABLE is on the other side of the
 * wire: a host asked again sends from the mark stored on the task row, so what
 * crosses again is this task's own reply and what was sent after it, rather
 * than the conversation's last sixty rows (`transport/server-handler.ts`, K5).
 * A FINISHED task is read from its mark too, since that is how a message sent
 * after our request ended is collected, so every such pull replays that task's
 * sends and this key is what makes each one land once
 * (`reconcile.test.ts`). This is also why
 * `chat.inject` could not be used:
 * its schema forbids an idempotency key, so a retry would append twice.
 *
 * NO LABEL, AND NO BRACKETED PREFIX. `appendAssistantTranscriptMessage` renders
 * a label as `[label]\n\n` in front of the text, and `docs/conversations.md`
 * forbids bracketed prefixes and pretend-user turns by name. Who said it is a
 * property of the chat -- its agent IS the imported one -- and the roster's
 * execution kind is what the UI badges.
 *
 * AN INPUT-REQUIRED QUESTION IS AN ORDINARY QUESTION. A task state that carries
 * a message is the remote agent asking something, so it is this same assistant
 * row and no card of its own. Nothing here reads the state.
 *
 * THE EVENTS ARE THE ONES A LOCAL REPLY EMITS, and they are not emitted here:
 * `appendInjectedAssistantMessageToTranscript` already publishes
 * `emitSessionTranscriptUpdate` on both its write paths, and the gateway's own
 * listeners turn that into the `chat` broadcast and the per-session push. So an
 * open chat updates live through the same path a local reply uses, and this
 * module hand-rolls no second notification to keep in step. What it does pass is
 * the canonical session key, so that listener does not have to go and find it.
 */

import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { scheduleAutoTitle } from "../../gateway/auto-title/titler.js";
import { appendAssistantTranscriptMessage } from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { indexTranscriptMessage } from "../../sessions/session-index-message.js";
import type { A2aContext } from "../store/types.js";

const log = createSubsystemLogger("a2a-conversation");

export type A2aProjectionAppendResult =
  /** Written, and the transcript event has gone out. */
  | { status: "appended"; messageId?: string }
  /** This correlation key is already in the transcript. Nothing was written. */
  | { status: "duplicate" }
  /** The chat is gone, or the transcript could not be written. */
  | { status: "failed"; reason: "session_missing" | "write_failed"; detail: string };

/**
 * Append one projected reply.
 *
 * `createIfMissing` is deliberately FALSE. The conversation row was found and
 * its state checked before this is called, so the chat exists; a transcript
 * file that does not is a broken local state, and creating one here would put
 * the reply in a file detached from the session it claims to belong to. A late
 * message must never bring a conversation back, and the honest failure is the
 * one that says so.
 */
export function appendA2aProjectedReply(params: {
  context: A2aContext;
  /** The peer's text, already through the wire envelope's own validation. */
  text: string;
  /** `a2aCorrelationKey(...)`, which is what makes a retry append once. */
  correlationKey: string;
}): A2aProjectionAppendResult {
  const text = params.text.trim();
  if (!text) {
    // A message with no text is not a reply. Writing an empty assistant row
    // would put a turn in the transcript that says the agent answered nothing.
    return { status: "failed", reason: "write_failed", detail: "the peer's message carried no text" };
  }

  const { cfg, storePath, entry, canonicalKey } = loadSessionEntry(params.context.localSessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId || !storePath) {
    return {
      status: "failed",
      reason: "session_missing",
      detail: `no session entry for ${params.context.localSessionKey}`,
    };
  }

  // The chat's own agent, resolved the way every other writer resolves it.
  // For this path it is the imported agent, which is the point: the row is
  // that agent's, in that agent's chat.
  const agentId = resolveSessionAgentId({ sessionKey: params.context.localSessionKey, config: cfg });
  const appended = appendAssistantTranscriptMessage({
    message: text,
    sessionId,
    storePath,
    sessionFile: entry?.sessionFile,
    agentId,
    playerOneSessionVersion: entry?.playerOneSessionVersion,
    createIfMissing: false,
    idempotencyKey: params.correlationKey,
    broadcastSessionKey: canonicalKey,
  });

  if (!appended.ok) {
    return { status: "failed", reason: "write_failed", detail: appended.error ?? "unknown error" };
  }
  // The dedupe returns ok with no message: the key was already in the file, so
  // nothing was appended and nothing was broadcast. Reporting that as `appended`
  // would tell a peer its retry had been delivered a second time.
  if (!appended.messageId) {
    return { status: "duplicate" };
  }
  // THE CATALOGUE AND THE TITLE, AS A LOCAL REPLY GETS THEM. A local agent's
  // answer is counted by the hook its run fires and titled when the run ends;
  // this answer has no run here, so both are asked for by name, from the same
  // two functions. Without them the chat never reached the sidebar at all.
  if (appended.message) {
    indexTranscriptMessage({
      sessionKey: canonicalKey,
      agentId,
      message: appended.message,
      logger: log,
      source: "a2a projection",
    });
  }
  scheduleAutoTitle({ sessionKey: canonicalKey });
  return { status: "appended", messageId: appended.messageId };
}
