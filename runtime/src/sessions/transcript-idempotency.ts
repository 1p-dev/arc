import { Buffer } from "node:buffer";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { readClientMessageId } from "./client-message-id.js";
import { openTranscriptSync, readTranscriptFileSync } from "./transcript-file.js";
import { readMidTurnClientMessageId } from "./transcript-records.js";

/**
 * "Has this transcript already got an entry with this idempotency key?",
 * answered from the end of the file.
 *
 * WHY THIS IS ONE MODULE. Two copies of this question shipped, with two
 * different answers. `gateway/system-entry.ts` reads the trailing megabyte and
 * only reads the whole file when the file is smaller than that; the outbound
 * delivery mirror in `config/sessions/transcript.ts` read the WHOLE transcript,
 * split it and `JSON.parse`d every line -- on every turn that sends a message to
 * a channel, which is most of them. Same question, same dedup guarantee, one
 * bounded and one linear in the chat. So the window, the seek, the partial-line
 * trim and the line scan live here once and both callers import them; the only
 * thing that differs between them is what they return, which is the caller's
 * business.
 *
 * WHY A TAIL IS ENOUGH. Dedup here guards a duplicate SEND -- a retried
 * delivery, a resent command, a reconnecting client replaying its outbox -- and
 * a duplicate of that kind arrives within seconds of the original, so the entry
 * it would duplicate is among the last few in the file. It is not a permanent
 * uniqueness index and was never able to be one: a key whose entry has since
 * been compacted away is already invisible to a whole-file scan.
 *
 * ONE MEGABYTE is the window `gateway/system-entry.ts` chose and has run with:
 * hundreds of entries on an ordinary transcript, and bounded by a constant
 * rather than by the chat, which is the whole point.
 */
export const IDEMPOTENCY_TAIL_BYTES = 1024 * 1024;

/**
 * What a caller wants back about the matching entry. `undefined` means no entry
 * in the window carried this key.
 */
export type TranscriptIdempotencyMatch = {
  /** The matching entry's id, when it has one. The delivery mirror returns it
   *  to its caller as the message id of the append it did not have to make. */
  entryId?: string;
};

/** What one parsed transcript line is asked. The window, the seek and the scan are the same for every question. */
type EntryQuestion = (entry: Record<string, unknown>) => boolean;

const carriesIdempotencyKey =
  (idempotencyKey: string): EntryQuestion =>
  (entry) =>
    (entry.message as { idempotencyKey?: unknown } | undefined)?.idempotencyKey === idempotencyKey;

function matchLine(line: string, asks: EntryQuestion): TranscriptIdempotencyMatch | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  let parsed: Record<string, unknown> | null;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown> | null;
  } catch {
    // A malformed or half-written line is not the entry we are looking for.
    // Both originals skipped it and kept scanning.
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || !asks(parsed)) {
    return undefined;
  }
  return typeof parsed.id === "string" && parsed.id ? { entryId: parsed.id } : {};
}

function scanWindow(content: string, asks: EntryQuestion): TranscriptIdempotencyMatch | undefined {
  for (const line of content.split(/\r?\n/)) {
    const match = matchLine(line, asks);
    if (match) {
      return match;
    }
  }
  return undefined;
}

/**
 * Drop the leading partial entry from a window that started mid-file. A seek
 * lands in the middle of a line and may also land inside a multi-byte
 * character; the first newline is where the first whole entry begins.
 */
function dropLeadingPartialLine(content: string): string {
  const firstNewline = content.indexOf("\n");
  return firstNewline >= 0 ? content.slice(firstNewline + 1) : content;
}

/**
 * The trailing window as text, whole lines only, and whether it is the whole
 * file. Throws when the transcript cannot be read: the caller decides what that
 * means.
 */
export function readTranscriptTailSync(transcriptPath: string): { content: string; wholeFile: boolean } {
  const size = fs.statSync(transcriptPath).size;
  if (size <= IDEMPOTENCY_TAIL_BYTES) {
    // turn-path: whole-read allowed because the branch is taken only when the
    // whole file is smaller than the tail window, so the read is bounded by
    // IDEMPOTENCY_TAIL_BYTES and not by the transcript.
    return { content: readTranscriptFileSync(transcriptPath), wholeFile: true };
  }
  const fd = openTranscriptSync(transcriptPath);
  try {
    const buf = Buffer.allocUnsafe(IDEMPOTENCY_TAIL_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, IDEMPOTENCY_TAIL_BYTES, size - IDEMPOTENCY_TAIL_BYTES);
    return { content: dropLeadingPartialLine(buf.toString("utf-8", 0, bytesRead)), wholeFile: false };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The tail window, read synchronously. For callers that are themselves
 * synchronous (`gateway/system-entry.ts` is called from sync writers).
 *
 * An unreadable transcript answers "not present": dedup is best effort and the
 * append that follows is the honest outcome when the file cannot be read.
 */
export function findIdempotentEntryInTranscriptTailSync(
  transcriptPath: string,
  idempotencyKey: string,
): TranscriptIdempotencyMatch | undefined {
  try {
    return scanWindow(readTranscriptTailSync(transcriptPath).content, carriesIdempotencyKey(idempotencyKey));
  } catch {
    return undefined;
  }
}

/**
 * The same window, read through `fs.promises`, for callers that are already
 * asynchronous. The delivery mirror is one, and it runs on the per-turn reply
 * path, so the read it pays should not be a synchronous one either.
 */
export async function findIdempotentEntryInTranscriptTail(
  transcriptPath: string,
  idempotencyKey: string,
): Promise<TranscriptIdempotencyMatch | undefined> {
  return await scanTail(transcriptPath, carriesIdempotencyKey(idempotencyKey));
}

export function isPersistedSystemEntryMessage(message: unknown, key: string | undefined): boolean {
  if (typeof key !== "string" || !key.trim() || !message || typeof message !== "object") {
    return false;
  }
  const rec = message as { role?: unknown; idempotencyKey?: unknown; provenance?: { kind?: unknown } };
  return rec.role === "user" && rec.idempotencyKey === key && rec.provenance?.kind === "internal_system";
}

export async function findSystemEntryInTranscriptTail(transcriptPath: string, key: string | undefined) {
  return typeof key === "string" && key.trim()
    ? await scanTail(transcriptPath, (e) => e.type === "message" && isPersistedSystemEntryMessage(e.message, key))
    : undefined;
}

/**
 * "Is this client's message in the transcript yet?", from the same window.
 *
 * A DIFFERENT KEY, THE SAME QUESTION. A delivered input is written into the
 * transcript when its turn STARTS, carrying the delivery's key as its
 * `clientMessageId`: on the user row, or, when it was injected into a turn that
 * was already running, on the mid-turn message. A caller that wants to write
 * something BENEATH that message asks here whether it has landed. Both shapes
 * are read by their own owners; this module adds only the window.
 */
export async function findClientMessageInTranscriptTail(
  transcriptPath: string,
  clientMessageId: string,
): Promise<TranscriptIdempotencyMatch | undefined> {
  return await scanTail(
    transcriptPath,
    (entry) =>
      readClientMessageId(entry.message) === clientMessageId || readMidTurnClientMessageId(entry) === clientMessageId,
  );
}

export type TranscriptCandidateMatch = {
  matchedId: string;
  entryId?: string;
};

/**
 * Single-pass tail check over one or more candidate ids across all three entry
 * shapes (`message.idempotencyKey`, `message.clientMessageId`, and mid-turn
 * `details.clientMessageId`). Runs a cheap raw-string `includes` gate per id
 * before splitting or parsing any JSONL line so fresh ids pay zero JSON parses.
 */
export async function findAnyClientMessageOrIdempotencyKeyInTranscriptTail(
  transcriptPath: string,
  candidateIds: readonly string[],
): Promise<TranscriptCandidateMatch | undefined> {
  if (candidateIds.length === 0) {
    return undefined;
  }
  const content = await readTailContent(transcriptPath);
  if (!content) {
    return undefined;
  }
  const presentIds = candidateIds.filter((id) => id.length > 0 && content.includes(id));
  if (presentIds.length === 0) {
    return undefined;
  }
  const targets = new Set(presentIds);
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: Record<string, unknown> | null;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const msgIdem = (parsed.message as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
    const matchedId =
      typeof msgIdem === "string" && targets.has(msgIdem)
        ? msgIdem
        : (() => {
            const clientId = readClientMessageId(parsed.message);
            if (clientId && targets.has(clientId)) {
              return clientId;
            }
            const midTurnId = readMidTurnClientMessageId(parsed);
            return midTurnId && targets.has(midTurnId) ? midTurnId : undefined;
          })();
    if (matchedId) {
      return typeof parsed.id === "string" && parsed.id ? { matchedId, entryId: parsed.id } : { matchedId };
    }
  }
  return undefined;
}

async function readTailContent(transcriptPath: string): Promise<string | undefined> {
  let handle: fsPromises.FileHandle | undefined;
  try {
    handle = await fsPromises.open(transcriptPath, "r");
    const size = (await handle.stat()).size;
    const length = Math.min(size, IDEMPOTENCY_TAIL_BYTES);
    if (length === 0) {
      return undefined;
    }
    const position = size - length;
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buf, offset, length - offset, position + offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
    }
    const content = buf.toString("utf-8", 0, offset);
    return position === 0 ? content : dropLeadingPartialLine(content);
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function scanTail(transcriptPath: string, asks: EntryQuestion): Promise<TranscriptIdempotencyMatch | undefined> {
  const content = await readTailContent(transcriptPath);
  return content ? scanWindow(content, asks) : undefined;
}
