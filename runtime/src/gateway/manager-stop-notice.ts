import { readSystemEntryType } from "../sessions/system-entry-reader.js";
import { readTranscriptTailBranch, type TranscriptBranchReader } from "../sessions/transcript-tail-branch.js";
import { resolveTranscriptPath } from "./server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "./session-utils.lookup.js";
import { appendSystemEntryInSessionLane } from "./system-entry.js";

/**
 * How far back the tail is read for a notice the session has not read yet.
 * A stop notice sits at the end of what the session was doing, and anything
 * the session answered after it marks it read, so the newest entries settle it.
 */
const NOTICE_TAIL_ENTRIES = 64;

/**
 * Has the session a manager's stop notice it has not read yet: one with no
 * reply of its own after it? A second stop while one is unread writes nothing
 * new (arc lane F review, finding 4: a kill then a kill-all wrote two notices
 * to every session the two reached). Once the session has answered, or a job
 * resume has told it the stop is over, the stop is history, and a later halt
 * is a new one to tell it about.
 */
export function hasUnreadManagerStop(
  reader: TranscriptBranchReader,
  maxEntries: number = NOTICE_TAIL_ENTRIES,
): boolean {
  let entry = reader.getLeafEntry();
  for (let seen = 0; entry && seen < maxEntries; seen += 1) {
    const record = entry as { type?: unknown; parentId?: unknown; message?: { role?: unknown } };
    if (record.type === "message" && record.message) {
      if (record.message.role === "assistant") {
        return false;
      }
      const type = readSystemEntryType(record.message);
      if (type === "manager-stop") {
        return true;
      }
      // A job resume ended every stop before it (`jobs/lifecycle/worker-resume-notice.ts`):
      // a halt after that is a new one to tell the session about.
      if (type === "worker-resumed") {
        return false;
      }
    }
    entry = typeof record.parentId === "string" ? reader.getEntry(record.parentId) : undefined;
  }
  return false;
}

/**
 * Thrown inside the lane to leave the transcript as it is: an unread notice is
 * already there. The lane's write turns a throw into `{ ok: false, error }`,
 * so the veto is told apart by this message.
 */
const UNREAD_NOTICE = "an unread manager-stop notice is already in this transcript";

function sessionHasUnreadManagerStop(sessionKey: string): boolean {
  const { storePath, entry } = loadSessionEntry(sessionKey);
  if (!entry?.sessionId) {
    return false;
  }
  const transcriptPath = resolveTranscriptPath({
    sessionId: entry.sessionId,
    storePath,
    ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
  });
  if (!transcriptPath) {
    return false;
  }
  const branch = readTranscriptTailBranch({ transcriptPath, maxEntries: NOTICE_TAIL_ENTRIES });
  return "reader" in branch && hasUnreadManagerStop(branch.reader);
}

/**
 * Queue a manager's stop notice on the session's lane, behind its stopped run,
 * so it is in the transcript before the session's next model call. Decided in
 * the lane, under the transcript lock, so two stops cannot both see no notice.
 * When nothing is written, `reason` says why: "unread-notice", or the write's
 * own error.
 */
export async function writeManagerStopNotice(params: {
  sessionKey: string;
  text: string;
  idempotencyKey: string;
}): Promise<{ written: boolean; reason?: string }> {
  const result = await appendSystemEntryInSessionLane(
    { sessionKey: params.sessionKey, type: "manager-stop", text: params.text, idempotencyKey: params.idempotencyKey },
    {
      beforeTranscriptWrite: () => {
        if (sessionHasUnreadManagerStop(params.sessionKey)) {
          throw new Error(UNREAD_NOTICE);
        }
      },
    },
  );
  if (result.ok) {
    return { written: true };
  }
  return { written: false, reason: result.error === UNREAD_NOTICE ? "unread-notice" : (result.error ?? "unknown") };
}
