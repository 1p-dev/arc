import fs from "node:fs";
import path from "node:path";
import { readTranscriptFileSync } from "../sessions/transcript-file.js";
import { readTranscriptLinesOffLoop } from "../sessions/transcript-line-stream.js";
import { onSessionTranscriptMutation } from "../sessions/transcript-mutations.js";
import type { TranscriptEntry } from "./rebuild.js";

/** How often a transcript that is rewritten during the read is read from its start before it is read in one go. */
const OFF_LOOP_ATTEMPTS = 3;

/** The reads in all, those of lines appended meanwhile included, before it is read in one go. */
const MAX_PASSES = 20;

/** How often a chat that moves to another transcript during the read is followed before the read is made in one go. */
const LOCATE_ATTEMPTS = 3;

/** The entry a transcript line holds, or null: a blank line, or a half-written tail line. */
function parseEntry(line: string): TranscriptEntry | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && typeof (parsed as { id?: unknown }).id === "string"
      ? (parsed as TranscriptEntry)
      : null;
  } catch {
    return null;
  }
}

/** Every entry of a transcript file, in file order; a line that is not an entry is skipped. */
export function readTranscriptEntriesSync(transcriptPath: string): TranscriptEntry[] | null {
  let text: string;
  try {
    text = readTranscriptFileSync(transcriptPath);
  } catch {
    return null;
  }
  return text.split("\n").flatMap((line) => parseEntry(line) ?? []);
}

/** What has been read of a transcript so far: its entries, and where the next read goes on. */
type ReadSoFar = { entries: TranscriptEntry[]; bytes: number; ino?: string; atLineEnd: boolean };

/**
 * The same entries, read in pieces so a long transcript never holds the event
 * loop. The answer is the file as it stands when this returns, since a caller
 * that replaces a chat's cards from it must not miss an entry: lines appended
 * during the read are read from where it ended, so a chat that is being written
 * still finishes, and a file rewritten or replaced meanwhile is read again from
 * its start. One that keeps being rewritten is read in one go.
 */
export async function readTranscriptEntries(transcriptPath: string): Promise<TranscriptEntry[] | null> {
  const resolved = path.resolve(transcriptPath);
  let rewritten = false;
  // A rewrite in place keeps the inode and may leave the file longer, so the size alone cannot tell it from an append.
  const stopListening = onSessionTranscriptMutation((mutation) => {
    const onlyAdds =
      mutation.kind === "append" || (mutation.kind === "invalidate" && mutation.reason === "unseeded_append");
    if (!onlyAdds && mutation.path === resolved) {
      rewritten = true;
    }
  });
  try {
    let fullReads = 0;
    let read: ReadSoFar | null = null;
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      if (!read) {
        if (fullReads === OFF_LOOP_ATTEMPTS) {
          break;
        }
        fullReads += 1;
        rewritten = false;
        read = { entries: [], bytes: 0, atLineEnd: true };
      }
      const current: ReadSoFar = read;
      const scan = await readTranscriptLinesOffLoop(
        transcriptPath,
        (line) => {
          const entry = parseEntry(line);
          if (entry) {
            current.entries.push(entry);
          }
        },
        { startOffset: current.bytes },
      );
      current.bytes += scan.bytesRead;
      current.atLineEnd = scan.bytesRead > 0 ? scan.endsWithNewline : current.atLineEnd;
      const ino = scan.snapshotAfter?.ino;
      const now = fs.statSync(transcriptPath, { bigint: true });
      const sameFile = ino === now.ino.toString() && (current.ino ?? ino) === ino;
      current.ino = ino;
      const size = Number(now.size);
      if (rewritten || !sameFile || size < current.bytes || (size > current.bytes && !current.atLineEnd)) {
        read = null;
      } else if (size === current.bytes) {
        return current.entries;
      }
    }
  } catch {
    return null;
  } finally {
    stopListening();
  }
  return readTranscriptEntriesSync(transcriptPath);
}

/**
 * The entries of the transcript a chat has when this returns. A reset gives the
 * chat a new transcript, and one that lands during the read must not leave the
 * old transcript's entries as the chat's: the new one is read instead. Null
 * when the chat has no transcript.
 */
export async function readCurrentTranscriptEntries(locate: () => string | null): Promise<TranscriptEntry[] | null> {
  let transcriptPath = locate();
  for (let attempt = 0; transcriptPath && attempt < LOCATE_ATTEMPTS; attempt += 1) {
    const entries = await readTranscriptEntries(transcriptPath);
    const current = locate();
    if (current === transcriptPath) {
      return entries;
    }
    transcriptPath = current;
  }
  return transcriptPath ? readTranscriptEntriesSync(transcriptPath) : null;
}
