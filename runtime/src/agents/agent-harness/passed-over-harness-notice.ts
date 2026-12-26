/** Writes the line about a passed-over harness (`passed-over-harness.ts`) into the new chat. */

import { appendSystemEntryMakingTranscript } from "../../gateway/system-entry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getQueueSize } from "../../process/command-queue.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";

const log = createSubsystemLogger("agent-harness");

/**
 * Write the line into the chat, whose row is saved by now, before its first turn. Never costs the chat its start, and
 * never holds the message up behind a turn that already runs there (another first message's): the line then follows it.
 */
export async function noticePassedOverHarness(
  params: { sessionKey: string; note: string | undefined },
  append: typeof appendSystemEntryMakingTranscript = appendSystemEntryMakingTranscript,
): Promise<void> {
  if (!params.note) {
    return;
  }
  // Read before the line is queued: once it is, the lane is never empty.
  const laneBusy = getQueueSize(resolveSessionLane(params.sessionKey)) > 0;
  const writing = writeNotice(params.sessionKey, params.note, append);
  if (!laneBusy) {
    await writing;
  }
}

/** Logs a failure and never rejects. */
async function writeNotice(
  sessionKey: string,
  text: string,
  append: typeof appendSystemEntryMakingTranscript,
): Promise<void> {
  let failed: string | undefined;
  try {
    const written = await append({
      sessionKey,
      type: "system-notice",
      severity: "info",
      text,
      // The chat page draws a system notice only for a source it lists (`ui/src/lib/system-entry-visibility.ts`).
      data: { source: "account-pools", event: "harness-passed-over" },
      // Two first messages at once both decide where the chat runs.
      idempotencyKey: "harness-passed-over",
    });
    failed = written.ok ? undefined : (written.error ?? "unknown");
  } catch (error) {
    failed = formatErrorMessage(error);
  }
  if (failed !== undefined) {
    log.warn(`evt=harness-passed-over-notice-failed session=${sessionKey} error=${failed}`);
  }
}
