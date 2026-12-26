import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveExistingSessionTranscriptPath } from "../gateway/session-utils.fs.js";
import { readTranscriptTailBranch, type TranscriptBranchReader } from "../sessions/transcript-tail-branch.js";
import { extractAssistantText } from "./tools/sessions-helpers.js";

/**
 * Did a helper's run end by choosing to say nothing (`NO_REPLY`)?
 *
 * `chat.history` leaves silent rows out, so a reader of it finds the reply of
 * an earlier run and takes it for this run's result. The transcript has them.
 */

/** How far back from the leaf the walk goes. A longer run is taken as not silent. */
const SILENT_TURN_WALK_ENTRIES = 256;

type AssistantRow = { role?: unknown; timestamp?: unknown; stopReason?: unknown };
type BranchEntry = { type?: unknown; parentId?: unknown; message?: AssistantRow };

/**
 * Pure over the reader. True when the last words of the run that began at
 * `startedAt` are the silent token and the run finished no other reply. A run
 * can finish its report and then answer a late message with `NO_REPLY`: its
 * result is the report, so that is not silence. Text written between tool
 * calls is progress, not a finished reply.
 */
export function runEndedSilentlyOnBranch(reader: TranscriptBranchReader, startedAt: number): boolean {
  let silent = false;
  let entry = reader.getLeafEntry() as BranchEntry | undefined;
  for (let hops = 0; entry && hops < SILENT_TURN_WALK_ENTRIES; hops += 1) {
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role === "assistant") {
      if (typeof message.timestamp !== "number") {
        return false;
      }
      if (message.timestamp < startedAt) {
        return silent;
      }
      const text = extractAssistantText(message)?.trim();
      if (!silent) {
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          return false;
        }
        if (text && !isSilentReplyText(text, SILENT_REPLY_TOKEN)) {
          return false;
        }
        silent = Boolean(text);
      } else if (text && message.stopReason === "stop" && !isSilentReplyText(text, SILENT_REPLY_TOKEN)) {
        return false;
      }
    }
    if (typeof entry.parentId !== "string") {
      return silent;
    }
    entry = reader.getEntry(entry.parentId) as BranchEntry | undefined;
  }
  return false;
}

/** `runEndedSilentlyOnBranch` for a stored session. False when its transcript can't be read. */
export function runEndedSilently(params: {
  entry: Pick<SessionEntry, "sessionId" | "sessionFile"> | undefined;
  storePath: string;
  startedAt: number;
}): boolean {
  const sessionId = params.entry?.sessionId;
  if (!sessionId) {
    return false;
  }
  try {
    const transcriptPath = resolveExistingSessionTranscriptPath(sessionId, params.storePath, params.entry?.sessionFile);
    if (!transcriptPath) {
      return false;
    }
    const branch = readTranscriptTailBranch({ transcriptPath, maxEntries: SILENT_TURN_WALK_ENTRIES });
    return "reader" in branch && runEndedSilentlyOnBranch(branch.reader, params.startedAt);
  } catch {
    return false;
  }
}
