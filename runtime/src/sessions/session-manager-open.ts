import { dirname, resolve as resolvePath } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { recordLoopHolder } from "../infra/loop-holders.js";
import { refuseTranscriptLink } from "./transcript-file.js";
import { readTranscriptLinesOffLoop } from "./transcript-line-stream.js";
import { isTranscriptSeqEntry } from "./transcript-records.js";
import { seedSessionTranscriptSeqFromOffLoopScan } from "./transcript-seq.js";

/**
 * Open a session transcript without holding the event loop for the length of it.
 *
 * WHY. `SessionManager.open` reads and parses the WHOLE transcript in its
 * constructor -- `_setSessionFile` calls `loadEntriesFromFile`, an
 * `openSync`/`readSync` loop with a `JSON.parse` per line -- and every turn on a
 * session starts by calling it (`run/attempt.ts`), as does every compaction
 * (`compact.ts`). The cost is linear in the transcript, it is entirely
 * synchronous, and a turn is a queued task on that session's lane, so it lands
 * on the loop as one indivisible block.
 *
 * That is the 0.3.197 tenant's worst block and it is not a queue drain:
 *
 *   21:09:04.815 [event-loop] blocked for 12848ms (busiest lane in that window:
 *                session:agent:main:main (1 task(s), 12948ms))
 *   21:09:05.705 lane wait exceeded: lane=session:agent:main:main
 *                waitedMs=13804 queueAhead=0
 *
 * ONE task, `queueAhead=0`, on the operator's main session, whose transcript is
 * of the order of 100 MB. The 0.3.196 drain budget bounds what a lane's QUEUE
 * sums to; it cannot bound one task's own synchronous prefix, and this is that
 * prefix.
 *
 * WHAT THIS DOES. The same read and the same parse, in 1 MB chunks through
 * `fs.promises`, awaiting between them so timers fire and the readiness probe is
 * answered while it runs -- then hands the finished entries to the manager,
 * which builds its index over an array already in memory. Measured on the dev
 * box against a 96 MB fixture of the shape the concurrency e2e grows:
 *
 *   SessionManager.open, page cache warm       459 ms, one block
 *   this loader                                 22 ms on the loop
 *                                              (395 ms wall, 97 slices,
 *                                               worst slice 7 ms)
 *
 * The worst slice is bounded by the chunk size rather than by the file, so the
 * loop cost stops growing with the transcript. Cold, the gap is far wider
 * again: the read half is the larger one whenever the file is not in the page
 * cache (0.3.194 measured 5.3x between a cold and a warm read of the same file),
 * and this pays that half asynchronously too.
 *
 * WHY NOT the alternatives. Holding a live `SessionManager` warm across turns
 * would remove the load entirely, and it is a change to how sessions are held in
 * memory, not a loader: a cached manager goes stale the moment any writer that
 * is not on the session's lane appends -- `appendSystemEntryWarm` deliberately
 * is not (queueing there deadlocks the project tools) -- and a stale manager
 * writing a transcript is the fork hazard the whole system-entry design exists
 * to avoid. Moving the parse to a worker thread costs a structured clone of
 * every entry back across the boundary, which is the same allocation on the same
 * loop with a copy added.
 *
 * WHY THE CONSTRUCTOR. `SessionManager`'s constructor already takes preloaded
 * entries -- `open()` itself uses that argument for legacy files whose header
 * exceeds pi's bounded scan -- but it is not exposed on a static, and the class
 * declares the constructor private. So this reaches it through one cast, in one
 * place, behind a shape check: the arity is asserted before use and any mismatch
 * falls back to `SessionManager.open`, which is always correct and only slow.
 * `runtime/package.json` pins pi to an exact version, and
 * `session-manager-open.test.ts` proves entry-for-entry parity with
 * `SessionManager.open` on a real transcript, so an upgrade that changed this
 * would arrive as a red test rather than as a silent behaviour change.
 */

/**
 * The pi constructor signature this loader depends on:
 * `(cwd, sessionDir, sessionFile, persist, newSessionOptions, preloadedFileEntries)`.
 * Checked before the cast is used, so a pi upgrade that changed it falls back
 * rather than passing entries into a parameter that no longer means that.
 */
const PI_SESSION_MANAGER_CONSTRUCTOR_ARITY = 6;

/** Why the whole-file synchronous open was used after all. */
export type SessionManagerOpenFallbackReason =
  | "no_transcript_file"
  | "empty_transcript_file"
  | "not_a_pi_session"
  | "file_changed_under_read"
  | "transcript_unreadable"
  | "pi_constructor_shape";

export type SessionManagerOpenResult = {
  manager: SessionManager;
  /** `preloaded` when the entries were parsed off the loop, else the reason. */
  path: "preloaded" | `whole-file:${SessionManagerOpenFallbackReason}`;
  /** Loop time this open occupied: the constructor alone, or the whole call. */
  loopMs: number;
};

type PiFileEntry = { type?: unknown; id?: unknown; cwd?: unknown };

type PiSessionManagerConstructor = new (
  cwd: string,
  sessionDir: string,
  sessionFile: string,
  persist: boolean,
  newSessionOptions: undefined,
  preloadedFileEntries: PiFileEntry[],
) => SessionManager;

/**
 * Read and parse a transcript into pi's `FileEntry[]`, asynchronously.
 *
 * Line for line what `loadEntriesFromFile` does, and it has to stay that way:
 * blank lines skipped, unparseable lines skipped (a transcript's last line can
 * be half-written), the decoder carried across chunk boundaries so a multi-byte
 * character split by a read is not corrupted, and the trailing partial line
 * parsed after the loop. `null` means the caller should take the synchronous
 * path instead.
 */
async function loadTranscriptEntriesOffLoop(
  transcriptPath: string,
): Promise<
  | { entries: PiFileEntry[]; rawSeq: number; scan: Awaited<ReturnType<typeof readTranscriptLinesOffLoop>> }
  | { failed: SessionManagerOpenFallbackReason }
> {
  const entries: PiFileEntry[] = [];
  let rawSeq = 0;
  let scan: Awaited<ReturnType<typeof readTranscriptLinesOffLoop>>;
  try {
    scan = await readTranscriptLinesOffLoop(transcriptPath, (line) => {
      const parsed = pushParsedEntry(entries, line);
      if (parsed && isTranscriptSeqEntry(parsed)) {
        rawSeq += 1;
      }
    });
  } catch (err) {
    return {
      failed: (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "no_transcript_file" : "transcript_unreadable",
    };
  }
  if (scan.sizeBytes === 0) {
    return { failed: "empty_transcript_file" };
  }
  // Another writer on this transcript is a bug in its own right -- the callers
  // hold the session write lock -- but a loader that answered from a file that
  // changed mid-read would turn that bug into a lost or duplicated entry, so it
  // defers to the synchronous open, which reads the file in one go.
  if (scan.changedUnderRead) {
    return { failed: "file_changed_under_read" };
  }
  const header = entries[0];
  if (!header || header.type !== "session" || typeof header.id !== "string") {
    // `loadEntriesFromFile` returns [] here and `_setSessionFile` then throws
    // "not a valid pi session" (or starts a new session for a zero-byte file).
    // Both are the synchronous path's to report, with its own message.
    return { failed: "not_a_pi_session" };
  }
  return { entries, rawSeq, scan };
}

function pushParsedEntry(entries: PiFileEntry[], line: string): PiFileEntry | undefined {
  if (!line.trim()) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(line) as PiFileEntry;
    entries.push(parsed);
    return parsed;
  } catch {
    // Skip malformed lines, exactly as `parseSessionEntryLine` does.
    return undefined;
  }
}

/**
 * `SessionManager.open(transcriptPath)`, with the read and the parse moved off
 * the event loop.
 *
 * Every uncertainty resolves to the synchronous open: it is always correct, and
 * being wrong here means a turn reading a transcript that is not the one on
 * disk. `holderName` is the loop-holder the time is charged to, so the
 * `[event-loop] blocked` warning can name this section rather than only the lane
 * the turn was queued on.
 */
export async function openSessionManagerOffLoop(
  transcriptPath: string,
  holderName: string,
): Promise<SessionManagerOpenResult> {
  if ((SessionManager as unknown as { length: number }).length !== PI_SESSION_MANAGER_CONSTRUCTOR_ARITY) {
    return openSynchronously(transcriptPath, holderName, "pi_constructor_shape");
  }
  const loaded = await loadTranscriptEntriesOffLoop(transcriptPath);
  if (!("entries" in loaded)) {
    return openSynchronously(transcriptPath, holderName, loaded.failed);
  }

  const header = loaded.entries[0];
  const cwd = typeof header?.cwd === "string" ? header.cwd : process.cwd();
  const resolved = resolvePath(transcriptPath);
  seedSessionTranscriptSeqFromOffLoopScan({
    transcriptPath: resolved,
    rawSeq: loaded.rawSeq,
    snapshotBefore: loaded.scan.snapshotBefore,
    snapshotAfter: loaded.scan.snapshotAfter,
  });
  // pi keeps the path and appends to it; a link put there since the read is refused too (#169).
  refuseTranscriptLink(resolved);
  const startedAt = Date.now();
  const manager = new (SessionManager as unknown as PiSessionManagerConstructor)(
    cwd,
    dirname(resolved),
    resolved,
    true,
    undefined,
    loaded.entries,
  );
  const loopMs = Date.now() - startedAt;
  recordLoopHolder(`${holderName}:preloaded`, loopMs);
  return { manager, path: "preloaded", loopMs };
}

function openSynchronously(
  transcriptPath: string,
  holderName: string,
  reason: SessionManagerOpenFallbackReason,
): SessionManagerOpenResult {
  const startedAt = Date.now();
  refuseTranscriptLink(transcriptPath);
  // turn-path: whole-read allowed because this IS the named fallback: every
  // uncertainty in the off-loop loader lands here, where the open is always
  // correct and only slow, and the reason it fell back is charged to a loop
  // holder so the log names it rather than leaving it to be inferred.
  const manager = SessionManager.open(transcriptPath);
  const loopMs = Date.now() - startedAt;
  recordLoopHolder(`${holderName}:whole-file:${reason}`, loopMs);
  return { manager, path: `whole-file:${reason}`, loopMs };
}
