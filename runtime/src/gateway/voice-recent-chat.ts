/**
 * The recent part of a chat, read for a Fast voice call started in it: its
 * last messages that were said, on the chat's active path, and its latest
 * compaction summary. `voice/realtime-context.ts` decides what was said and
 * builds what the voice is given.
 *
 * BOUNDED. A transcript can run to tens of megabytes, and this runs as a
 * call starts, so it reads the transcript's tail (`readTranscriptTailBranch`)
 * and walks the active branch back from the leaf, a rewound or forked
 * branch's old entries being off it. It stops once it has the last
 * `RECENT_CHAT_MESSAGES` said messages and the latest compaction, or after
 * `MAX_ENTRIES_WALKED` entries, however many tool steps sit between them. A
 * tail it cannot read (an old header, a line mid-write) falls back to a whole
 * read for a transcript of at most `WHOLE_READ_MAX_BYTES`, and to nothing for
 * a larger one. Any failure gives nothing: the call then starts without
 * context.
 */

import fs from "node:fs/promises";
import { filterTranscriptMessageForNonOwner } from "../sessions/owner-failure-redaction.js";
import { readTranscriptFile } from "../sessions/transcript-file.js";
import { readDisplayedMidTurnText } from "../sessions/transcript-records.js";
import { readTranscriptTailBranch, type TranscriptBranchReader } from "../sessions/transcript-tail-branch.js";
import { chatMessageForVoice, RECENT_CHAT_MESSAGES } from "../voice/realtime-context.js";
import { resolveExistingSessionTranscriptPath } from "./session-utils.fs.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

/** How far back the walk goes from the leaf, tool steps and results included. */
const MAX_ENTRIES_WALKED = 400;
/** The largest transcript read whole when its tail cannot be. */
const WHOLE_READ_MAX_BYTES = 8 * 1024 * 1024;

type TranscriptRecord = Record<string, unknown>;

function asRecord(value: unknown): TranscriptRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as TranscriptRecord) : undefined;
}

/** What a transcript record said, as a stored message, or undefined. A mid-turn message is the operator's. */
function saidMessage(record: TranscriptRecord, ownerVisibility: boolean): unknown {
  if (record.type === "message") {
    let message = record.message;
    if (!ownerVisibility) {
      const filtered = filterTranscriptMessageForNonOwner(message);
      if (filtered.drop) {
        return undefined;
      }
      message = filtered.message;
    }
    return chatMessageForVoice(message) ? message : undefined;
  }
  const midTurn = readDisplayedMidTurnText(record);
  return midTurn ? { role: "user", content: midTurn } : undefined;
}

/** The said messages (oldest first) and the latest compaction summary, from records newest first. */
export function collectRecentChat(
  newestFirst: Iterable<unknown>,
  opts?: { ownerVisibility?: boolean },
): { messages: unknown[]; summary?: string } {
  const ownerVisibility = opts?.ownerVisibility !== false;
  const messages: unknown[] = [];
  let summary: string | undefined;
  let walked = 0;
  for (const entry of newestFirst) {
    const record = asRecord(entry);
    walked += 1;
    if (record?.type === "compaction") {
      if (summary === undefined && typeof record.summary === "string" && record.summary.trim()) {
        summary = record.summary;
      }
    } else if (record && messages.length < RECENT_CHAT_MESSAGES) {
      const said = saidMessage(record, ownerVisibility);
      if (said) {
        messages.unshift(said);
      }
    }
    if ((messages.length >= RECENT_CHAT_MESSAGES && summary !== undefined) || walked >= MAX_ENTRIES_WALKED) {
      break;
    }
  }
  return { messages, ...(summary === undefined ? {} : { summary }) };
}

function* walkBranch(reader: TranscriptBranchReader): Generator<TranscriptRecord> {
  const seen = new Set<string>();
  let at = asRecord(reader.getLeafEntry());
  while (at && typeof at.id === "string" && !seen.has(at.id)) {
    seen.add(at.id);
    yield at;
    at = typeof at.parentId === "string" ? asRecord(reader.getEntry(at.parentId)) : undefined;
  }
}

function parseRecords(text: string): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const record = asRecord(JSON.parse(line));
      if (record) {
        records.push(record);
      }
    } catch {
      // A torn line: skip it.
    }
  }
  return records;
}

/** A whole transcript's records on its active path, newest first; in file order for one with no chain. */
function activePathNewestFirst(records: readonly TranscriptRecord[]): TranscriptRecord[] {
  if (!records.some((record) => typeof record.parentId === "string")) {
    return records.toReversed();
  }
  const byId = new Map<string, TranscriptRecord>();
  for (const record of records) {
    if (typeof record.id === "string") {
      byId.set(record.id, record);
    }
  }
  const leaf = records.findLast((record) => typeof record.id === "string");
  return [
    ...walkBranch({
      getLeafEntry: () => leaf,
      getEntry: (id) => byId.get(id),
    }),
  ];
}

/** The chat's recent said messages and latest compaction summary, from a whole transcript's text. */
export function recentChatFromTranscript(
  text: string,
  opts?: { ownerVisibility?: boolean },
): { messages: unknown[]; summary?: string } {
  return collectRecentChat(activePathNewestFirst(parseRecords(text)), opts);
}

/** The recent part of the chat behind this session key, or nothing when it has no transcript yet. */
export async function readRecentChatForVoice(
  sessionKey: string,
  opts?: { ownerVisibility?: boolean },
): Promise<{ messages: unknown[]; summary?: string }> {
  try {
    const { storePath, entry } = loadSessionEntry(sessionKey);
    if (!entry?.sessionId) {
      return { messages: [] };
    }
    const transcriptPath = resolveExistingSessionTranscriptPath(entry.sessionId, storePath, entry.sessionFile);
    if (!transcriptPath) {
      return { messages: [] };
    }
    const branch = readTranscriptTailBranch({ transcriptPath, maxEntries: MAX_ENTRIES_WALKED });
    if ("reader" in branch) {
      return collectRecentChat(walkBranch(branch.reader), opts);
    }
    const { size } = await fs.stat(transcriptPath);
    if (size > WHOLE_READ_MAX_BYTES) {
      return { messages: [] };
    }
    return recentChatFromTranscript(await readTranscriptFile(transcriptPath), opts);
  } catch {
    return { messages: [] };
  }
}
