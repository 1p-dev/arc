import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, readSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import {
  CURRENT_SESSION_VERSION,
  type SessionManager,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent/core/session-manager";
import { appendTranscriptSync, openTranscriptSync } from "./transcript-file.js";
import { invalidateSessionTranscriptMutation } from "./transcript-mutations.js";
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
 * the window, a file another writer moved under the read. The caller then takes
 * the full `SessionManager` path, which handles all of it and reseeds the
 * accelerators on the way through. Being wrong here corrupts a transcript, so
 * every uncertainty about the FILE resolves to "not me".
 *
 * A missing sequence seed is not one of those uncertainties, and treating it as
 * one is what this writer was fixed for: see `appendTranscriptEntryByTail`.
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
  /**
   * False when the append was placed without a sequence seed this process could
   * prove current, so the accelerators were invalidated rather than chained and
   * no sequence is reported. The entry is on disk either way; this says which of
   * the two bounded paths placed it, and it is the number worth counting when
   * asking how often a busy session loses its seed.
   */
  seeded: boolean;
};

/**
 * Why this transcript was not eligible for the bounded tail write, and the
 * caller must open a `SessionManager` over the whole file instead.
 *
 * The fallback used to be silent: no log, no counter, and every refusal reason
 * unobservable from outside the process. The 0.3.195 shakedown was asked to
 * count the falls back and could only report "0 by structure, not by
 * measurement" -- a dead search that reads exactly like a clean result
 * (abnormality N6). These names are what the one info line at the caller
 * carries, so the next reading counts something real.
 */
export type TailAppendFallbackReason =
  /** The file changed between the two reads of it: another writer is active. */
  | "file_changed_under_read"
  /** Zero bytes on disk. */
  | "empty_transcript_file"
  /** Open or read failed (missing, unreadable, a directory). */
  | "transcript_unreadable"
  /** The session header is absent or written by a version this writer cannot mirror. */
  | "header_not_current"
  /** The last line has no terminator: the file is mid-write or truncated. */
  | "partial_last_line"
  /** A JSON scalar line, which pi indexes and this writer cannot mirror safely. */
  | "unparseable_tail_entry"
  /** The leaf entry carries no usable id to hang the new entry from. */
  | "leaf_entry_without_id"
  /** The scan reached its ceiling without finding an entry boundary. */
  | "tail_scan_window_exhausted"
  /**
   * No sequence seed this process could prove current, and the caller asked for
   * one (`requireSeed`). The raw sequence is a count of every
   * sequence-consuming entry from the start of the file, so it cannot be read
   * out of a tail window at any price: the only way to learn it from cold is
   * the whole-file path, which seeds the cache on its way through and makes
   * every later append on this transcript bounded again.
   */
  | "sequence_seed_unavailable";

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
function readTranscriptEnds(fd: number, size: number): TranscriptEnds | TailAppendFallbackReason {
  if (!headerIsCurrent(fd, size)) {
    return "header_not_current";
  }
  const lastByte = readAt(fd, 1, size - 1);
  if (!lastByte || lastByte[0] !== 0x0a) {
    // A file that does not end on a line boundary is mid-write or truncated.
    return "partial_last_line";
  }

  for (let window = TAIL_SCAN_BYTES; ; window = Math.min(window * 8, MAX_TAIL_SCAN_BYTES)) {
    const length = Math.min(window, size);
    const start = size - length;
    const buffer = readAt(fd, length, start);
    if (!buffer) {
      return "transcript_unreadable";
    }
    let text: string;
    if (start === 0) {
      text = buffer.toString("utf8");
    } else {
      // Drop the leading partial entry: it may also start mid-character.
      const firstNewline = buffer.indexOf(0x0a);
      if (firstNewline === -1) {
        if (length >= MAX_TAIL_SCAN_BYTES || length >= size) {
          return "tail_scan_window_exhausted";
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
        // A JSON scalar line: pi would index it, we cannot mirror that safely.
        return "unparseable_tail_entry";
      }
      if (entry.type === "session") {
        continue; // the header, and any stray duplicate, is skipped by _buildIndex
      }
      return typeof entry.id === "string" && entry.id ? { leafId: entry.id } : "leaf_entry_without_id";
    }

    // No entry in the window. Only a transcript whose whole content we just read
    // can honestly be called header-only.
    if (start === 0) {
      return { leafId: null };
    }
    if (length >= MAX_TAIL_SCAN_BYTES || length >= size) {
      return "tail_scan_window_exhausted";
    }
  }
}

/**
 * Append `message` as a child of the current leaf. Returns null when this
 * transcript is not eligible and the caller must use `SessionManager`.
 *
 * `onFallback` is called exactly once, with the reason, on every null return.
 * It exists because the fallback used to be silent -- see
 * `TailAppendFallbackReason`, and abnormality N6 of the 0.3.195 shakedown.
 */
export function appendTranscriptEntryByTail(params: {
  transcriptPath: string;
  message: TailAppendableMessage;
  onFallback?: (reason: TailAppendFallbackReason) => void;
  /**
   * Refuse rather than append without a sequence seed.
   *
   * The unseeded append below is deliberate and stays the default: it is the
   * 0.3.196 fix, and for a system entry losing the accelerator beats holding
   * the loop for 1170 ms to learn a number the append does not need.
   *
   * It is NOT free for every caller. An entry whose append is broadcast as
   * `session.message` carries `messageSeq` in the payload, and the UI orders
   * live messages by it while the SSE history stream waits on it -- so an
   * unseeded append there is not a lost accelerator but a changed event
   * contract, and a message that never arrives in order or at all. Callers on
   * that path pass this, take the whole-file path when the seed is missing, and
   * get a seeded cache out of it: the cost is one read on a cold transcript,
   * not one per append.
   */
  requireSeed?: boolean;
}): TranscriptTailAppendResult | null {
  const fallback = (reason: TailAppendFallbackReason): null => {
    try {
      params.onFallback?.(reason);
    } catch {
      // A caller's own logging must never turn a fallback into a failure.
    }
    return null;
  };

  const transcriptPath = resolvePath(params.transcriptPath);
  // A cached sequence seed, when this process holds one it can still prove
  // current. It is a pure in-memory lookup, and it buys two things: the entry's
  // raw sequence, and a certificate the accelerators can chain from.
  //
  // Its ABSENCE used to end this function, and that was the defect. A seed is an
  // accelerator, not a safety property -- everything below that keeps this
  // writer honest (the header version, the line boundary, the leaf read) is
  // independent of it -- so refusing for want of one sent the caller into
  // `SessionManager.open`, a whole-file read and parse on the event loop, to
  // learn a number the append does not need. On the 0.3.196 burst that was
  // measured at 1170 ms of held loop for one project-move notice on a 96 MB
  // transcript, under the holder name
  // `system-entry:whole-file:sequence_seed_unavailable`. And it is a RACE, not
  // a cold start: any other writer's append between the seed and this call
  // drops it, so a busy session lost the seed as fast as it could take one.
  //
  // Without a seed the append still happens, bounded; what changes is that the
  // accelerators are invalidated rather than chained, and no sequence is
  // reported. Readers then re-derive from the file, which is what they already
  // do whenever an append cannot be certified.
  const plan = planTailTranscriptAppend(transcriptPath);
  if (!plan && params.requireSeed) {
    return fallback("sequence_seed_unavailable");
  }

  let ends: TranscriptEnds | TailAppendFallbackReason;
  let fd: number | undefined;
  try {
    fd = openTranscriptSync(transcriptPath);
    const size = Number(fstatSync(fd, { bigint: true }).size);
    if (size === 0 || plan?.snapshot.size === 0) {
      return fallback("empty_transcript_file");
    }
    // A seed was validated against this file a moment ago; if the size has moved
    // since, another writer is active and the leaf is not ours.
    if (plan && size !== plan.snapshot.size) {
      return fallback("file_changed_under_read");
    }
    ends = readTranscriptEnds(fd, size);
    // Unseeded, the `fstat` above is the only currency this read has, so prove
    // it held for the length of the read. The window is one bounded tail scan --
    // orders of magnitude smaller than the seed-to-plan window that loses the
    // seed in the first place, which spans an entire asynchronous pass over the
    // file.
    if (!plan && Number(fstatSync(fd, { bigint: true }).size) !== size) {
      return fallback("file_changed_under_read");
    }
  } catch {
    return fallback("transcript_unreadable");
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
  if (typeof ends === "string") {
    return fallback(ends);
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

  appendTranscriptSync(transcriptPath, `${JSON.stringify(entry)}\n`);

  // The entry is on disk from here on. Losing the sequence costs the accelerator
  // (the mutation bus is told, and readers re-derive from the file); it must
  // never be reported as a failed append.
  if (!plan) {
    try {
      // `writer_gap` is exactly what this is: a write no accelerator can chain
      // from, made behind whatever in-memory state other readers hold. Telling
      // the bus is what makes the unseeded append safe -- every tracker for this
      // path marks itself unreliable and re-derives, instead of counting on from
      // a sequence that no longer describes the file.
      invalidateSessionTranscriptMutation({ path: transcriptPath, reason: "writer_gap" });
    } catch {
      // The bus refusing a notification cannot unwrite the entry.
    }
    return { entryId: entry.id, seeded: false };
  }
  let messageSeq: number | undefined;
  try {
    messageSeq = certifyTailTranscriptAppend(plan, entry);
  } catch {
    messageSeq = undefined;
  }
  return { entryId: entry.id, seeded: true, ...(messageSeq === undefined ? {} : { messageSeq }) };
}
