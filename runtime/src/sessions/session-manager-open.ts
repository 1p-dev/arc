import { Buffer } from "node:buffer";
import { dirname, resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { recordLoopHolder } from "../infra/loop-holders.js";
import {
  attachTailLoadedSessionManager,
  createPreCompactionMetadataScanBuilder,
  getTranscriptPreCompactionMetadata,
  setTranscriptPreCompactionMetadata,
  type TranscriptPreCompactionMetadata,
} from "./session-manager-tail.js";
import { openTranscript, refuseTranscriptLink } from "./transcript-file.js";
import { readTranscriptLinesOffLoop } from "./transcript-line-stream.js";
import type { TranscriptFileSnapshot } from "./transcript-mutations.js";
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
export const COMPACTED_TAIL_OPEN_MAX_BYTES = 16 * 1024 * 1024;
const TAIL_OPEN_CHUNK_BYTES = 64 * 1024;
const HEADER_SCAN_CHUNK_BYTES = 4096;
const HEADER_SCAN_MAX_BYTES = 1024 * 1024;
const TAIL_SLICE_YIELD_BUDGET_MS = 10;
const NEWLINE_BYTE = 0x0a;

/** Why the whole-file synchronous open was used after all. */
export type SessionManagerOpenFallbackReason =
  | "no_transcript_file"
  | "empty_transcript_file"
  | "not_a_pi_session"
  | "file_changed_under_read"
  | "transcript_unreadable"
  | "pi_constructor_shape";

/** Why an opted-in compacted-tail open fell back to a full open. */
export type SessionManagerTailFallbackReason =
  | "no_measured_base_prompt"
  | "no_watermark"
  | "empty_transcript_file"
  | "header_unreadable"
  | "header_version_not_3"
  | "no_compaction"
  | "missing_or_odd_first_kept_entry_id"
  | "tail_over_cap"
  | "malformed_tail_line"
  | "duplicate_entry_id"
  | "parent_cycle"
  | "no_pre_tail_entries"
  | "file_changed_under_read"
  | "no_transcript_file"
  | "transcript_unreadable";

export type SessionManagerOpenOptions = {
  /**
   * Opt into opening `[header] + [firstKeptEntryId..EOF]` for compacted v3
   * transcripts when the pre-compaction watermark is warm. Any uncertainty
   * falls back to the full off-loop open and reports `tailFallbackReason`.
   */
  preferCompactedTail?: boolean;
  /** Override the 16 MiB reverse-scan cap (for tests). */
  maxTailBytes?: number;
};

export type SessionManagerOpenResult = {
  manager: SessionManager;
  /** `tail` for compacted-tail open, `preloaded` for full off-loop open, else the sync reason. */
  path: "tail" | "preloaded" | `whole-file:${SessionManagerOpenFallbackReason}`;
  /** Loop time this open occupied: the constructor alone, or the whole call. */
  loopMs: number;
  /** Set when `preferCompactedTail` was requested and fell back to a full open. */
  tailFallbackReason?: SessionManagerTailFallbackReason;
};

type PiFileEntry = {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  cwd?: unknown;
  version?: unknown;
  firstKeptEntryId?: unknown;
};

type PiSessionManagerConstructor = new (
  cwd: string,
  sessionDir: string,
  sessionFile: string,
  persist: boolean,
  newSessionOptions: undefined,
  preloadedFileEntries: PiFileEntry[],
) => SessionManager;

function statToSnapshot(stat: {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  dev: bigint;
  ino: bigint;
}): TranscriptFileSnapshot | undefined {
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    birthtimeNs: stat.birthtimeNs.toString(),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
  };
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function readExactAsync(
  handle: Awaited<ReturnType<typeof openTranscript>>,
  length: number,
  position: number,
): Promise<Buffer | undefined> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      return undefined;
    }
    offset += bytesRead;
  }
  return buffer;
}

async function readSessionHeaderAsync(
  handle: Awaited<ReturnType<typeof openTranscript>>,
  sizeBytes: number,
): Promise<{ header: PiFileEntry; headerEndOffset: number } | { fallback: SessionManagerTailFallbackReason }> {
  const maxScan = Math.min(sizeBytes, HEADER_SCAN_MAX_BYTES);
  const chunks: Buffer[] = [];
  let offset = 0;
  let newlineOffset = -1;
  while (offset < maxScan) {
    const toRead = Math.min(HEADER_SCAN_CHUNK_BYTES, maxScan - offset);
    const chunk = await readExactAsync(handle, toRead, offset);
    if (!chunk) {
      return { fallback: "file_changed_under_read" };
    }
    const nl = chunk.indexOf(NEWLINE_BYTE);
    if (nl !== -1) {
      chunks.push(chunk.subarray(0, nl));
      newlineOffset = offset + nl;
      break;
    }
    chunks.push(chunk);
    offset += toRead;
  }
  if (newlineOffset === -1) {
    return { fallback: offset < sizeBytes ? "header_unreadable" : "no_compaction" };
  }
  const headerLine = Buffer.concat(chunks).toString("utf8");
  if (!headerLine.trim()) {
    return { fallback: "header_unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerLine);
  } catch {
    return { fallback: "header_unreadable" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { fallback: "header_unreadable" };
  }
  const header = parsed as PiFileEntry;
  if (header.type !== "session" || typeof header.id !== "string" || header.id.length === 0) {
    return { fallback: "header_unreadable" };
  }
  if (header.version !== CURRENT_SESSION_VERSION) {
    return { fallback: "header_version_not_3" };
  }
  return { header, headerEndOffset: newlineOffset + 1 };
}

type TailLoadSuccess = {
  entries: PiFileEntry[];
  tailStartEntryId: string;
  compactionEntryId: string;
  preCompactionMeta: TranscriptPreCompactionMetadata;
  tailHasThinkingLevelChange: boolean;
};

async function tryLoadCompactedTailOffLoop(
  resolvedPath: string,
  maxTailBytes: number,
): Promise<TailLoadSuccess | { fallback: SessionManagerTailFallbackReason }> {
  let handle: Awaited<ReturnType<typeof openTranscript>>;
  try {
    handle = await openTranscript(resolvedPath);
  } catch (err) {
    return {
      fallback: (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "no_transcript_file" : "transcript_unreadable",
    };
  }

  try {
    const before = await handle.stat({ bigint: true });
    const snapshotBefore = statToSnapshot(before);
    if (!snapshotBefore || snapshotBefore.size <= 0) {
      return { fallback: "empty_transcript_file" };
    }
    const preCompactionMeta = getTranscriptPreCompactionMetadata(resolvedPath, snapshotBefore);
    if (!preCompactionMeta) {
      return { fallback: "no_watermark" };
    }
    if (!preCompactionMeta.hasCompaction) {
      return { fallback: "no_compaction" };
    }

    const headerRead = await readSessionHeaderAsync(handle, snapshotBefore.size);
    if ("fallback" in headerRead) {
      return headerRead;
    }
    const { header, headerEndOffset } = headerRead;
    if (headerEndOffset >= snapshotBefore.size) {
      return { fallback: "no_compaction" };
    }

    let windowStart = snapshotBefore.size;
    let totalBytesRead = 0;
    let carryRight: Buffer = Buffer.alloc(0);
    const parsedChunksReverse: PiFileEntry[][] = [];
    const byId = new Map<string, PiFileEntry>();
    let leafEntry: PiFileEntry | undefined;
    let activeWalkNextId: string | null | undefined;
    const visitedIds = new Set<string>();
    let targetCompaction: PiFileEntry | undefined;
    let targetFirstKeptId: string | undefined;
    let foundFirstKeptOnActivePath = false;

    while (windowStart > headerEndOffset && totalBytesRead < maxTailBytes) {
      const bytesToRead = Math.min(TAIL_OPEN_CHUNK_BYTES, windowStart - headerEndOffset, maxTailBytes - totalBytesRead);
      const chunkStart = windowStart - bytesToRead;
      const chunk = await readExactAsync(handle, bytesToRead, chunkStart);
      if (!chunk) {
        return { fallback: "file_changed_under_read" };
      }
      windowStart = chunkStart;
      totalBytesRead += bytesToRead;

      const combined = carryRight.length > 0 ? Buffer.concat([chunk, carryRight]) : chunk;
      let completeSlice: Buffer;
      if (windowStart === headerEndOffset) {
        completeSlice = combined;
        carryRight = Buffer.alloc(0);
      } else {
        const firstNl = combined.indexOf(NEWLINE_BYTE);
        if (firstNl === -1) {
          carryRight = combined;
          continue;
        }
        carryRight = combined.subarray(0, firstNl);
        completeSlice = combined.subarray(firstNl + 1);
      }

      const chunkEntries: PiFileEntry[] = [];
      const text = completeSlice.toString("utf8");
      let sliceStart = performance.now();
      let lineStart = 0;
      while (lineStart <= text.length) {
        const nlIdx = text.indexOf("\n", lineStart);
        const line = nlIdx === -1 ? text.slice(lineStart) : text.slice(lineStart, nlIdx);
        lineStart = nlIdx === -1 ? text.length + 1 : nlIdx + 1;
        if (!line.trim()) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return { fallback: "malformed_tail_line" };
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { fallback: "malformed_tail_line" };
        }
        const entry = parsed as PiFileEntry;
        if (entry.type === "session" || typeof entry.id !== "string" || entry.id.length === 0) {
          return { fallback: "malformed_tail_line" };
        }
        if (byId.has(entry.id)) {
          return { fallback: "duplicate_entry_id" };
        }
        byId.set(entry.id, entry);
        chunkEntries.push(entry);
        if (performance.now() - sliceStart >= TAIL_SLICE_YIELD_BUDGET_MS) {
          await yieldEventLoop();
          sliceStart = performance.now();
        }
      }

      if (chunkEntries.length === 0) {
        continue;
      }
      parsedChunksReverse.push(chunkEntries);
      if (leafEntry === undefined) {
        leafEntry = chunkEntries[chunkEntries.length - 1];
        activeWalkNextId = typeof leafEntry?.id === "string" ? leafEntry.id : null;
      }

      while (activeWalkNextId) {
        if (visitedIds.has(activeWalkNextId)) {
          return { fallback: "parent_cycle" };
        }
        const node = byId.get(activeWalkNextId);
        if (!node) {
          break;
        }
        visitedIds.add(activeWalkNextId);
        if (!targetCompaction) {
          if (node.type === "compaction") {
            if (typeof node.firstKeptEntryId !== "string" || node.firstKeptEntryId.trim().length === 0) {
              return { fallback: "missing_or_odd_first_kept_entry_id" };
            }
            if (node.firstKeptEntryId === node.id) {
              return { fallback: "missing_or_odd_first_kept_entry_id" };
            }
            targetCompaction = node;
            targetFirstKeptId = node.firstKeptEntryId;
          }
        } else if (node.id === targetFirstKeptId) {
          foundFirstKeptOnActivePath = true;
          break;
        }
        activeWalkNextId = typeof node.parentId === "string" && node.parentId.length > 0 ? node.parentId : null;
      }

      if (foundFirstKeptOnActivePath) {
        break;
      }
      if (activeWalkNextId === null) {
        return { fallback: targetCompaction ? "missing_or_odd_first_kept_entry_id" : "no_compaction" };
      }
    }

    if (!foundFirstKeptOnActivePath || !targetCompaction || !targetFirstKeptId) {
      if (windowStart > headerEndOffset) {
        return { fallback: "tail_over_cap" };
      }
      return { fallback: targetCompaction ? "missing_or_odd_first_kept_entry_id" : "no_compaction" };
    }

    const chronologicalEntries: PiFileEntry[] = [];
    for (let i = parsedChunksReverse.length - 1; i >= 0; i--) {
      for (const entry of parsedChunksReverse[i]) {
        chronologicalEntries.push(entry);
      }
    }
    const firstKeptIndex = chronologicalEntries.findIndex((entry) => entry.id === targetFirstKeptId);
    if (firstKeptIndex < 0) {
      return { fallback: "missing_or_odd_first_kept_entry_id" };
    }
    if (windowStart === headerEndOffset && firstKeptIndex === 0) {
      return { fallback: "no_pre_tail_entries" };
    }

    const tailEntries = chronologicalEntries.slice(firstKeptIndex);
    const compactionInTailIndex = tailEntries.findIndex((entry) => entry.id === targetCompaction?.id);
    if (compactionInTailIndex <= 0) {
      return { fallback: "missing_or_odd_first_kept_entry_id" };
    }
    const tailIdSet = new Set<string>();
    for (const entry of tailEntries) {
      if (typeof entry.id === "string") {
        tailIdSet.add(entry.id);
      }
    }
    for (const activeId of visitedIds) {
      if (!tailIdSet.has(activeId)) {
        return { fallback: "missing_or_odd_first_kept_entry_id" };
      }
    }

    const after = await handle.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs) {
      return { fallback: "file_changed_under_read" };
    }

    return {
      entries: [header, ...tailEntries],
      tailStartEntryId: targetFirstKeptId,
      compactionEntryId: String(targetCompaction.id),
      preCompactionMeta,
      tailHasThinkingLevelChange: tailEntries.some((entry) => entry.type === "thinking_level_change"),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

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
async function loadTranscriptEntriesOffLoop(transcriptPath: string): Promise<
  | {
      entries: PiFileEntry[];
      rawSeq: number;
      preCompactionMeta: TranscriptPreCompactionMetadata;
      scan: Awaited<ReturnType<typeof readTranscriptLinesOffLoop>>;
    }
  | { failed: SessionManagerOpenFallbackReason }
> {
  const entries: PiFileEntry[] = [];
  let rawSeq = 0;
  const preCompactionMetaBuilder = createPreCompactionMetadataScanBuilder();
  let scan: Awaited<ReturnType<typeof readTranscriptLinesOffLoop>>;
  try {
    scan = await readTranscriptLinesOffLoop(transcriptPath, (line) => {
      const parsed = pushParsedEntry(entries, line);
      if (parsed) {
        if (isTranscriptSeqEntry(parsed)) {
          rawSeq += 1;
        }
        preCompactionMetaBuilder.observe(parsed);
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
  return { entries, rawSeq, preCompactionMeta: preCompactionMetaBuilder.finalize(), scan };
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
  options?: SessionManagerOpenOptions,
): Promise<SessionManagerOpenResult> {
  if ((SessionManager as unknown as { length: number }).length !== PI_SESSION_MANAGER_CONSTRUCTOR_ARITY) {
    return openSynchronously(transcriptPath, holderName, "pi_constructor_shape");
  }
  const resolved = resolvePath(transcriptPath);
  let tailFallbackReason: SessionManagerTailFallbackReason | undefined;

  if (options?.preferCompactedTail) {
    const maxTailBytes = Math.max(1, Math.floor(options.maxTailBytes ?? COMPACTED_TAIL_OPEN_MAX_BYTES));
    const tailLoaded = await tryLoadCompactedTailOffLoop(resolved, maxTailBytes);
    if ("entries" in tailLoaded) {
      const header = tailLoaded.entries[0];
      const cwd = typeof header?.cwd === "string" ? header.cwd : process.cwd();
      // pi keeps the path and appends to it; a link put there since the read is refused too (#169).
      refuseTranscriptLink(resolved);
      const startedAt = Date.now();
      const manager = new (SessionManager as unknown as PiSessionManagerConstructor)(
        cwd,
        dirname(resolved),
        resolved,
        true,
        undefined,
        tailLoaded.entries,
      );
      attachTailLoadedSessionManager({
        manager,
        sessionFile: resolved,
        tailStartEntryId: tailLoaded.tailStartEntryId,
        compactionEntryId: tailLoaded.compactionEntryId,
        preCompactionMeta: tailLoaded.preCompactionMeta,
        tailHasThinkingLevelChange: tailLoaded.tailHasThinkingLevelChange,
      });
      const loopMs = Date.now() - startedAt;
      recordLoopHolder(`${holderName}:tail`, loopMs);
      return { manager, path: "tail", loopMs };
    }
    tailFallbackReason = tailLoaded.fallback;
  }

  const loaded = await loadTranscriptEntriesOffLoop(transcriptPath);
  if (!("entries" in loaded)) {
    const result = openSynchronously(transcriptPath, holderName, loaded.failed);
    return tailFallbackReason ? { ...result, tailFallbackReason } : result;
  }

  const header = loaded.entries[0];
  const cwd = typeof header?.cwd === "string" ? header.cwd : process.cwd();
  if (!loaded.scan.changedUnderRead && loaded.scan.snapshotAfter) {
    setTranscriptPreCompactionMetadata(resolved, loaded.scan.snapshotAfter, loaded.preCompactionMeta);
  }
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
  return {
    manager,
    path: "preloaded",
    loopMs,
    ...(tailFallbackReason ? { tailFallbackReason } : {}),
  };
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
