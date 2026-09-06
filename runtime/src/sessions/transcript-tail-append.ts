import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import {
  CURRENT_SESSION_VERSION,
  type SessionManager,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent/core/session-manager";
import { certifyTailTranscriptAppend, planTailTranscriptAppend } from "./transcript-seq.js";

/**
 * Append one entry to a session transcript by reading only its ends.
 *
 * WHY. `SessionManager.open` parses the WHOLE transcript in its constructor
 * (`_setSessionFile` -> `loadEntriesFromFile`), synchronously, on every call. On
 * the 0.3.194 tenant one resource-pressure notice on the operator's main session
 * cost 9016 ms cold and 1696 ms warm inside a single macrotask, and the gateway's
 * readiness probe went with it. Nothing in an append needs the middle of the
 * file:
 *
 *   - the parent is the current leaf, and pi's `_buildIndex` defines the leaf as
 *     the LAST non-session entry in file order -- the last line, near enough;
 *   - the session header (first line) says whether the file is a pi session at
 *     the current version, which is all `_setSessionFile` reads it for here;
 *   - the write itself is `appendFileSync` of one JSON line, which is exactly
 *     what pi's `_persist` does for a file it opened from disk (`flushed`, and
 *     the whole-file rewrite branch is for sessions pi has not flushed yet).
 *
 * SO this reads the head and the tail, appends the line, and certifies the
 * append on the mutation bus so the sequence seed and the chat-history index
 * chain from it instead of rescanning.
 *
 * It REFUSES (returns null) at the first sign that the file is not the ordinary
 * shape above -- an older session version that pi would migrate and rewrite, a
 * file that does not end on a line boundary, a last entry it cannot read inside
 * the window, a sequence seed this process cannot prove current. The caller then
 * takes the full `SessionManager` path, which handles all of it and reseeds the
 * accelerators on the way through. Being wrong here corrupts a transcript, so
 * every uncertainty resolves to "not me".
 */

/** Bounded scan for the first line. Pi bounds its own header discovery at 1 MB. */
const HEADER_SCAN_BYTES = 64 * 1024;
/** First tail window. One entry is normally a few kilobytes. */
const TAIL_SCAN_BYTES = 128 * 1024;
/** Give up (and fall back) rather than read the file into memory line by line. */
const MAX_TAIL_SCAN_BYTES = 4 * 1024 * 1024;

/** Exactly what `SessionManager.appendMessage` accepts, so the two writers
 *  cannot drift on the message shape they store. */
export type TailAppendableMessage = Parameters<SessionManager["appendMessage"]>[0];

export type TranscriptTailAppendResult = {
  entryId: string;
  /** The appended entry's raw transcript sequence, when it could be certified. */
  messageSeq?: number;
};

type TranscriptEnds = {
  /** Id of the last non-session entry, or null for a header-only transcript. */
  leafId: string | null;
};

function readAt(fd: number, length: number, position: number): Buffer | undefined {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = readSync(fd, buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      break;
    }
    offset += bytesRead;
  }
  return offset === length ? buffer : undefined;
}

function parseLine(line: string): Record<string, unknown> | null | undefined {
  if (!line.trim()) {
    return undefined; // blank: pi skips it too
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined; // malformed: pi skips it too
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/**
 * True when the first line is a pi session header at the version pi would NOT
 * migrate. A lower version makes `_setSessionFile` rewrite the whole file, and a
 * rewrite is not an append.
 */
function headerIsCurrent(fd: number, size: number): boolean {
  const buffer = readAt(fd, Math.min(HEADER_SCAN_BYTES, size), 0);
  if (!buffer) {
    return false;
  }
  const newlineIndex = buffer.indexOf(0x0a);
  const headerText = newlineIndex === -1 ? buffer.toString("utf8") : buffer.toString("utf8", 0, newlineIndex);
  if (newlineIndex === -1 && buffer.length < size) {
    return false; // header longer than the scan window
  }
  const header = parseLine(headerText);
  return Boolean(
    header && header.type === "session" && typeof header.id === "string" && header.version === CURRENT_SESSION_VERSION,
  );
}

/**
 * The leaf, read backwards from the end of the file. Mirrors `_buildIndex`,
 * which walks every entry in file order and leaves `leafId` on the last one that
 * is not the session header.
 */
function readTranscriptEnds(fd: number, size: number): TranscriptEnds | undefined {
  if (!headerIsCurrent(fd, size)) {
    return undefined;
  }
  const lastByte = readAt(fd, 1, size - 1);
  if (!lastByte || lastByte[0] !== 0x0a) {
    // A file that does not end on a line boundary is mid-write or truncated.
    return undefined;
  }

  for (let window = TAIL_SCAN_BYTES; ; window = Math.min(window * 8, MAX_TAIL_SCAN_BYTES)) {
    const length = Math.min(window, size);
    const start = size - length;
    const buffer = readAt(fd, length, start);
    if (!buffer) {
      return undefined;
    }
    let text: string;
    if (start === 0) {
      text = buffer.toString("utf8");
    } else {
      // Drop the leading partial entry: it may also start mid-character.
      const firstNewline = buffer.indexOf(0x0a);
      if (firstNewline === -1) {
        if (length >= MAX_TAIL_SCAN_BYTES || length >= size) {
          return undefined;
        }
        continue;
      }
      text = buffer.toString("utf8", firstNewline + 1);
    }

    const lines = text.split("\n");
    for (let index = lines.length - 1; index >= 0; index--) {
      const entry = parseLine(lines[index] ?? "");
      if (entry === undefined) {
        continue;
      }
      if (entry === null) {
        return undefined; // a JSON scalar line: pi would index it, we cannot mirror that safely
      }
      if (entry.type === "session") {
        continue; // the header, and any stray duplicate, is skipped by _buildIndex
      }
      return typeof entry.id === "string" && entry.id ? { leafId: entry.id } : undefined;
    }

    // No entry in the window. Only a transcript whose whole content we just read
    // can honestly be called header-only.
    if (start === 0) {
      return { leafId: null };
    }
    if (length >= MAX_TAIL_SCAN_BYTES || length >= size) {
      return undefined;
    }
  }
}

/**
 * Append `message` as a child of the current leaf. Returns null when this
 * transcript is not eligible and the caller must use `SessionManager`.
 */
export function appendTranscriptEntryByTail(params: {
  transcriptPath: string;
  message: TailAppendableMessage;
}): TranscriptTailAppendResult | null {
  // The sequence seed first: it is a pure in-memory lookup, and without it the
  // append could not report the entry's sequence without reading the whole file.
  const plan = planTailTranscriptAppend(params.transcriptPath);
  if (!plan) {
    return null;
  }

  let ends: TranscriptEnds | undefined;
  let fd: number | undefined;
  try {
    fd = openSync(plan.path, "r");
    const stat = fstatSync(fd, { bigint: true });
    // The seed was validated against this file a moment ago; if the size moved
    // between the two reads another writer is active and the leaf is not ours.
    if (Number(stat.size) !== plan.snapshot.size || plan.snapshot.size === 0) {
      return null;
    }
    ends = readTranscriptEnds(fd, plan.snapshot.size);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
  if (!ends) {
    return null;
  }

  const entry: SessionMessageEntry = {
    type: "message",
    // Pi's own id generator takes 8 hex characters and rejects them against the
    // in-memory index of every entry in the file; when that check cannot find a
    // free one it returns a full randomUUID. We have no such index -- reading it
    // is the cost this writer exists to avoid -- so we take pi's own fallback
    // directly. A duplicate id would be severe: pi's parent walk (`getBranch`,
    // `buildSessionPath`) has no cycle guard, so two entries sharing an id turn
    // a context build into an unbounded loop.
    id: randomUUID(),
    parentId: ends.leafId,
    // Pi stamps the ENTRY with the wall clock whatever the message body says
    // (`appendMessage`: `new Date().toISOString()`), so a caller-supplied `now`
    // must not reach this field or the entry order stops matching the file order.
    timestamp: new Date().toISOString(),
    // Pi widens the same way: `appendMessage` takes the message union and
    // stores it as the entry's `AgentMessage` without a runtime conversion.
    message: params.message as SessionMessageEntry["message"],
  };

  appendFileSync(plan.path, `${JSON.stringify(entry)}\n`);

  // The entry is on disk from here on. A failure to certify costs the sequence
  // accelerator (the mutation bus is told, and readers re-derive from the file);
  // it must never be reported as a failed append.
  let messageSeq: number | undefined;
  try {
    messageSeq = certifyTailTranscriptAppend(plan, entry);
  } catch {
    messageSeq = undefined;
  }
  return { entryId: entry.id, ...(messageSeq === undefined ? {} : { messageSeq }) };
}
