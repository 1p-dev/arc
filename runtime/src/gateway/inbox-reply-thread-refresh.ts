/**
 * Brings a queued inbox reply's "Recent inbox thread" lines up to date just before its turn runs.
 *
 * The session-input queue starts a chat's next row only when the row before it has ended, so by then the answer to an
 * earlier reply is in the transcript, although it was not when this reply was queued.
 */

import type { QueuedSessionInput, SessionInput } from "../agents/session-input/types.js";
import { replaceInboxThreadSection } from "../channels/operator/inbox-thread-section.js";
import { readRecentInboxThreadLines } from "../channels/operator/inbox-thread.js";
import { getOperatorRequest } from "../channels/operator/registry.js";

/** The row's input with its thread lines read again; the input as queued when there is nothing to read. */
export async function refreshInboxReplyThread(item: QueuedSessionInput): Promise<SessionInput> {
  const input = item.payload.input;
  const section = input.inboxThread;
  if (!section) {
    return input;
  }
  const thread = getOperatorRequest(section.requestId)?.thread ?? [];
  const lines = await readRecentInboxThreadLines(thread, { beforeMessageId: item.idempotencyKey });
  if (lines.length === 0) {
    return input;
  }
  if (input.kind === "system") {
    const text = replaceInboxThreadSection(input.text, section, lines);
    return text === undefined ? input : { ...input, text };
  }
  const extraSystemPrompt = replaceInboxThreadSection(input.extraSystemPrompt ?? "", section, lines);
  return extraSystemPrompt === undefined ? input : { ...input, extraSystemPrompt };
}
