import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveExistingSessionTranscriptPath } from "../gateway/session-utils.fs.js";
import { readTranscriptTailBranch, type TranscriptBranchReader } from "../sessions/transcript-tail-branch.js";
import { TURN_START_MESSAGE_FIELD } from "../sessions/turn-start-stamp.js";
import { extractAssistantText } from "./tools/sessions-helpers.js";

/**
 * Did a helper's run end by choosing to say nothing (`NO_REPLY`)?
 *
 * `chat.history` leaves silent rows out, so a reader of it finds the reply of
 * an earlier run and takes it for this run's result. The transcript has them.
 */

/** How far back from the leaf the walk goes. A longer run is taken as not silent. */
const SILENT_TURN_WALK_ENTRIES = 256;

type AssistantRow = { role?: unknown; timestamp?: unknown; stopReason?: unknown; content?: unknown };
type BranchEntry = { type?: unknown; parentId?: unknown; message?: AssistantRow };

function assistantRowOf(entry: BranchEntry): AssistantRow | undefined {
  return entry.type === "message" && entry.message?.role === "assistant" ? entry.message : undefined;
}

/** The turn a row was written in. A retry and a model fallback keep it, while each of them moves the run's start. */
function turnIdOf(row: AssistantRow): string | undefined {
  const id = (row as Record<string, unknown>)[TURN_START_MESSAGE_FIELD];
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

/** Words the run finished with, one cut at the output limit included. Text beside a tool call is progress. */
function isFinishedReply(row: AssistantRow, text: string | undefined): boolean {
  if (!text || isSilentReplyText(text, SILENT_REPLY_TOKEN)) {
    return false;
  }
  if (row.stopReason === "stop") {
    return true;
  }
  if (row.stopReason === "error" || row.stopReason === "aborted" || row.stopReason === "toolUse") {
    return false;
  }
  return !(
    Array.isArray(row.content) && row.content.some((block) => (block as { type?: unknown } | null)?.type === "toolCall")
  );
}

/**
 * Accepts the row the walk ends at, going back from the leaf: the first one of another turn than the newest reply that
 * names its turn. Some rows name none: a model that runs as a program writes its reply without an id, and so did older
 * builds. For those the run's start decides, and only words count, since a check before a compaction writes unnamed tool
 * calls inside a turn. The reader may start over from the same leaf with a larger window, which finds the same row.
 */
function createTurnEdge(startedAt: number): (entry: BranchEntry) => boolean {
  let turnId: string | undefined;
  return (entry) => {
    const row = assistantRowOf(entry);
    if (!row) {
      return false;
    }
    const id = turnIdOf(row);
    const beforeStart = typeof row.timestamp === "number" && row.timestamp < startedAt;
    if (id === undefined) {
      return beforeStart && Boolean(extractAssistantText(row)?.trim());
    }
    if (turnId === undefined && beforeStart) {
      return true;
    }
    turnId ??= id;
    return id !== turnId;
  };
}

/**
 * Pure over the reader. True when the last words of the run whose latest attempt began at `startedAt` are the silent
 * token and its turn finished no other reply. A run can finish its report and then answer a late message with
 * `NO_REPLY`: its result is the report, so that is not silence. Text written between tool calls is progress, not a
 * finished reply.
 *
 * `startedAt` shows that the newest words are this run's. It can't say where the run began, since a retry after the
 * report moves it: the turn id on the rows does, and `startedAt` stands in for rows without one.
 */
export function runEndedSilentlyOnBranch(reader: TranscriptBranchReader, startedAt: number): boolean {
  let silent = false;
  const isTurnEdge = createTurnEdge(startedAt);
  let entry = reader.getLeafEntry() as BranchEntry | undefined;
  for (let hops = 0; entry && hops < SILENT_TURN_WALK_ENTRIES; hops += 1) {
    if (isTurnEdge(entry)) {
      return silent;
    }
    const row = assistantRowOf(entry);
    if (row) {
      const text = extractAssistantText(row)?.trim();
      if (isFinishedReply(row, text)) {
        return false;
      }
      if (!silent) {
        if (typeof row.timestamp !== "number" || row.timestamp < startedAt) {
          return false;
        }
        if (row.stopReason === "error" || row.stopReason === "aborted") {
          return false;
        }
        if (text && !isSilentReplyText(text, SILENT_REPLY_TOKEN)) {
          return false;
        }
        silent = Boolean(text);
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
    // Without the stop, the reader wants all 256 entries. In a chat with large ones that is more than it may read, and
    // it refuses, however short the run was.
    const branch = readTranscriptTailBranch({
      transcriptPath,
      maxEntries: SILENT_TURN_WALK_ENTRIES,
      stopWhen: createTurnEdge(params.startedAt),
    });
    return "reader" in branch && runEndedSilentlyOnBranch(branch.reader, params.startedAt);
  } catch {
    return false;
  }
}
