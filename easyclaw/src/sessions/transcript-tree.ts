import { randomUUID } from "node:crypto";
import { once } from "node:events";
/**
 * Tree-aware, bounded-memory operations for pi-coding-agent session JSONL.
 *
 * A session file is a `parentId` tree, read two different ways:
 *   - the UI / sidebar reads it LINEARLY (file order) via `readSessionMessages`
 *     -- so it shows every entry in the file;
 *   - the LLM context (`buildSessionContext`) walks the TREE PATH from the leaf
 *     (pi infers the leaf as the LAST line of the file) up to the root.
 *
 * A line-level fork/rewrite that only filters lines can, after a
 * compaction/branch re-parent (where a `parentId` can point at a line that sits
 * LATER in the file than its child), keep a child while dropping its parent. The
 * kept child becomes the last line => pi's leaf, and `buildSessionContext` then
 * sees a stump: the transcript still shows hundreds of messages, but the model
 * resumes with almost none.
 *
 * Memory: every operation here is "index then stream". A single streaming pass
 * records ONE small metadata record per entry (id, parentId, role, byte range)
 * -- proportional to entry COUNT, not file SIZE. Output is produced by
 * random-reading byte ranges (fork/rewind, which copy entries verbatim in
 * path order) or by a second streaming line pass (delete, which rewrites
 * parentId in place). The full transcript is never held in memory. This keeps
 * the gateway off `--max-old-space-size` on multi-MB sessions, same contract as
 * transcript-stream.ts.
 */
import { createReadStream, createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as readline from "node:readline";
import { invalidateSessionTranscriptMutation } from "./transcript-mutations.js";
import { classifyTranscriptSeqEntry, type TranscriptSeqEntryKind } from "./transcript-records.js";

const NEWLINE = 0x0a;

export interface EntryMeta {
  /** Entry id, or null for unparseable / id-less lines. */
  id: string | null;
  parentId: string | null;
  role: string | null;
  /** Role-bearing message entry (user/assistant/toolResult/...). */
  isMessage: boolean;
  /** Seq-item kind (shared basis with the paged history index), or null for
   *  records that take no seq slot. */
  seqKind: TranscriptSeqEntryKind | null;
  /** Occupies one `seq` slot -- numbered identically to chat.history.page
   *  (message, compaction, or model/effort switch marker). The classifier is
   *  gateway-owned and shared through the session-transcript SDK seam, so the
   *  seqs the UI sends to fork/rewind/delete count the same records. */
  isSeqEntry: boolean;
  /** Assistant entry carrying at least one toolCall block. */
  hasToolCall: boolean;
  /** Byte range of the raw line in the source file (excludes the trailing newline). */
  byteStart: number;
  byteEnd: number;
}

export interface TranscriptIndex {
  /** Raw header line (`type:"session"`), or null. */
  headerLine: string | null;
  header: Record<string, unknown> | null;
  /** Entries in file order (header excluded). */
  entries: EntryMeta[];
  byId: Map<string, EntryMeta>;
  totalMessageCount: number;
}

/**
 * Stream the file once (as bytes, tracking exact offsets) and build the entry
 * index. Holds only metadata + the (small) header line.
 */
export async function indexTranscript(sourceFile: string): Promise<TranscriptIndex> {
  const entries: EntryMeta[] = [];
  const byId = new Map<string, EntryMeta>();
  let headerLine: string | null = null;
  let header: Record<string, unknown> | null = null;
  let totalMessageCount = 0;

  // Byte-accurate line splitter so byte ranges line up with later random reads.
  let pending: Buffer = Buffer.alloc(0);
  let lineStart = 0; // byte offset where `pending`'s line begins
  let consumed = 0; // total bytes accounted for (start of `pending`)

  const handleLine = (lineBuf: Buffer, byteStart: number) => {
    const byteEnd = byteStart + lineBuf.length;
    const text = lineBuf.toString("utf-8").trim();
    if (!text) return;
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (parsed?.type === "session") {
      headerLine = text;
      header = parsed as Record<string, unknown>;
      return;
    }
    const id = typeof parsed?.id === "string" ? parsed.id : null;
    const parentId = typeof parsed?.parentId === "string" ? parsed.parentId : null;
    const isDisplayedMidTurn =
      parsed?.type === "custom_message" &&
      parsed?.customType === "openclaw.mid_turn_message" &&
      typeof parsed?.details?.displayText === "string";
    const role = isDisplayedMidTurn
      ? "user"
      : parsed?.message && typeof parsed.message.role === "string"
        ? parsed.message.role
        : null;
    const seqKind = classifyTranscriptSeqEntry(parsed);
    const isMessage = seqKind === "message";
    const isSeqEntry = seqKind !== null;
    let hasToolCall = false;
    if (isMessage && role === "assistant" && Array.isArray(parsed.message.content)) {
      hasToolCall = parsed.message.content.some(
        (c: any) => c && (c.type === "toolCall" || c.type === "tool_use"),
      );
    }
    if (isMessage) totalMessageCount += 1;
    const meta: EntryMeta = {
      id,
      parentId,
      role,
      isMessage,
      seqKind,
      isSeqEntry,
      hasToolCall,
      byteStart,
      byteEnd,
    };
    entries.push(meta);
    if (id) byId.set(id, meta);
  };

  const input = createReadStream(sourceFile);
  for await (const chunk of input as AsyncIterable<Buffer>) {
    let buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    // `buf` starts at byte offset `lineStart`. Scan for newlines.
    let searchFrom = pending.length; // already scanned the carried-over prefix
    let nl: number;
    while ((nl = buf.indexOf(NEWLINE, searchFrom)) !== -1) {
      const lineBuf = buf.subarray(0, nl);
      handleLine(lineBuf, lineStart);
      const advance = nl + 1;
      lineStart += advance;
      consumed += advance;
      buf = buf.subarray(advance);
      searchFrom = 0;
    }
    pending = buf;
  }
  // Trailing line without a final newline.
  if (pending.length) handleLine(pending, lineStart);

  return { headerLine, header, entries, byId, totalMessageCount };
}

export interface CoherentPathResult {
  headerLine: string | null;
  header: Record<string, unknown> | null;
  targetFound: boolean;
  /** The cutoff seq landed on a switch marker with NO message/compaction
   *  before it (the session-open baseline prefix). targetFound is false, but
   *  unlike a past-the-end seq the caller asked for a real cut: rewind must
   *  treat this as rewind-to-zero, not a no-op (the UI's replay/edit of the
   *  FIRST message sends minSeq-1, which lands here on marker-opening chats). */
  steppedOffStart: boolean;
  /** Whether the cutoff entry reaches a true root (parentId === null). */
  reachedRoot: boolean;
  /** Byte ranges of the coherent path, root -> leaf order. */
  pathRanges: { byteStart: number; byteEnd: number }[];
  messageCount: number;
  totalMessageCount: number;
}

/**
 * Resolve a transcript `seq` using the shared gateway classifier in file
 * order -- the same numbering chat.history.page hands the UI -- then walk it
 * to the root. `cutoffSeq === Infinity` selects the whole session up to its
 * current tip.
 */
export function resolveCoherentPath(index: TranscriptIndex, cutoffSeq: number): CoherentPathResult {
  let seq = 0;
  let target: EntryMeta | null = null;
  let lastSeqEntry: EntryMeta | null = null;
  for (const e of index.entries) {
    if (e.isSeqEntry) {
      seq += 1;
      lastSeqEntry = e;
      if (seq === cutoffSeq) target = e;
    }
  }
  if (!target && cutoffSeq === Infinity) target = lastSeqEntry;

  // A cutoff can land on a model/effort switch marker (a divider the paged
  // history numbers like any item). A marker is not a conversation leaf --
  // resolve to the nearest preceding message/compaction in file order, so the
  // cut lands just before the divider rather than on it. When nothing
  // conversational precedes it (the session-open baseline marker prefix),
  // report steppedOffStart so rewind can distinguish "cut before everything"
  // from a past-the-end no-op.
  let steppedOffStart = false;
  if (target && target.seqKind !== "message" && target.seqKind !== "compaction") {
    const at = index.entries.indexOf(target);
    target = null;
    for (let i = at - 1; i >= 0; i--) {
      const e = index.entries[i];
      if (e.seqKind === "message" || e.seqKind === "compaction") {
        target = e;
        break;
      }
    }
    steppedOffStart = target === null;
  }

  if (!target) {
    return {
      headerLine: index.headerLine,
      header: index.header,
      targetFound: false,
      steppedOffStart,
      reachedRoot: false,
      pathRanges: [],
      messageCount: 0,
      totalMessageCount: index.totalMessageCount,
    };
  }

  const pathMeta: EntryMeta[] = [];
  const seen = new Set<EntryMeta>();
  let cur: EntryMeta | undefined = target;
  let reachedRoot = false;
  while (cur) {
    if (seen.has(cur)) break; // cycle
    seen.add(cur);
    pathMeta.push(cur);
    if (cur.parentId === null) {
      reachedRoot = true;
      break;
    }
    cur = index.byId.get(cur.parentId); // undefined => orphan
  }

  pathMeta.reverse(); // root -> leaf, so the LAST written line is the chosen leaf
  return {
    headerLine: index.headerLine,
    header: index.header,
    targetFound: true,
    steppedOffStart: false,
    reachedRoot,
    pathRanges: pathMeta.map((m) => ({ byteStart: m.byteStart, byteEnd: m.byteEnd })),
    messageCount: pathMeta.reduce((n, m) => n + (m.isMessage ? 1 : 0), 0),
    totalMessageCount: index.totalMessageCount,
  };
}

/** Convenience: index + resolve in one call (used by fork/rewind). */
export async function extractCoherentPath(
  sourceFile: string,
  cutoffSeq: number,
): Promise<CoherentPathResult> {
  const index = await indexTranscript(sourceFile);
  return resolveCoherentPath(index, cutoffSeq);
}

/**
 * Write `headerLine` then the given source byte ranges (verbatim, in order) to
 * `destination`. Ranges are random-read from `sourceFile` one at a time, so
 * peak memory is one line. If `inPlace`, writes to a sibling temp file and
 * atomically renames over `destination` on success.
 */
export async function writeRangesFromSource(params: {
  sourceFile: string;
  destination: string;
  headerLine: string;
  ranges: { byteStart: number; byteEnd: number }[];
  inPlace: boolean;
}): Promise<void> {
  const { sourceFile, destination, headerLine, ranges, inPlace } = params;
  const writeTarget = inPlace ? `${destination}.tmp.${randomUUID()}` : destination;
  const src = await fs.open(sourceFile, "r");
  const out = createWriteStream(writeTarget, { encoding: "utf-8" });
  const outErr = once(out, "error").then(([e]) => {
    throw e;
  });
  outErr.catch(() => {});

  const writeChunk = async (chunk: string | Buffer) => {
    if (!out.write(chunk)) await once(out, "drain");
  };

  try {
    await writeChunk(headerLine + "\n");
    for (const r of ranges) {
      const len = r.byteEnd - r.byteStart;
      if (len <= 0) continue;
      const buf = Buffer.allocUnsafe(len);
      await src.read(buf, 0, len, r.byteStart);
      await writeChunk(buf);
      await writeChunk("\n");
    }
    await new Promise<void>((resolve, reject) => {
      out.end((e: Error | null | undefined) => (e ? reject(e) : resolve()));
    });
    await src.close();
    if (inPlace) await fs.rename(writeTarget, destination);
    invalidateSessionTranscriptMutation({
      path: destination,
      reason: inPlace ? "rewrite" : "replace",
    });
  } catch (err) {
    try {
      out.destroy();
    } catch {
      /* ignore */
    }
    try {
      await src.close();
    } catch {
      /* ignore */
    }
    if (inPlace) {
      try {
        await fs.unlink(writeTarget);
      } catch {
        /* ignore */
      }
    }
    throw err;
  }
}

/** Write just a header line to `destination` (in-place: temp + rename). Used by rewind-to-zero. */
export async function writeHeaderOnly(destination: string, headerLine: string): Promise<void> {
  await writeRangesFromSource({
    sourceFile: destination,
    destination,
    headerLine,
    ranges: [],
    inPlace: true,
  });
}

export interface DeletePlan {
  ok: boolean;
  error?: string;
  removedIds: Set<string>;
  /** id -> new parentId for survivors whose parent was removed. */
  reparent: Map<string, string | null>;
  removedMessageCount: number;
  totalMessageCount: number;
}

/**
 * Plan a tree-aware delete: resolve seqs to entry ids, expand the removed set so
 * a deleted tool-calling assistant takes its toolResult children with it (the
 * orphaned-tool_result half is the one strict providers like OpenAI won't
 * repair; Anthropic heals it anyway), then re-parent every survivor to its
 * nearest surviving ancestor. Validates that the resulting leaf still reaches a
 * root before anything is written.
 *
 * Note: the rarer reverse case -- deleting a lone toolResult while its
 * tool-calling assistant survives -- is left alone (it would mean stripping a
 * block out of an assistant's content; Anthropic synthesises a result, and the
 * UI deletes whole turns, not lone tool results).
 */
export function planDelete(index: TranscriptIndex, removeSeqs: Set<number>): DeletePlan {
  const removedIds = new Set<string>();
  const childrenByParent = new Map<string, EntryMeta[]>();
  for (const e of index.entries) {
    if (e.parentId) {
      const arr = childrenByParent.get(e.parentId);
      if (arr) arr.push(e);
      else childrenByParent.set(e.parentId, [e]);
    }
  }

  // Resolve seqs -> entry ids.
  let seq = 0;
  let removedMessageCount = 0;
  for (const e of index.entries) {
    if (!e.isSeqEntry) continue;
    seq += 1;
    if (removeSeqs.has(seq) && e.id) {
      removedIds.add(e.id);
      if (e.isMessage) removedMessageCount += 1;
    }
  }

  if (removedIds.size === 0) {
    return {
      ok: false,
      error: "no_match",
      removedIds,
      reparent: new Map(),
      removedMessageCount: 0,
      totalMessageCount: index.totalMessageCount,
    };
  }

  // Tool-result guard: a removed tool-calling assistant takes its toolResult
  // children with it so no orphaned tool result is left behind.
  for (const id of [...removedIds]) {
    const e = id ? index.byId.get(id) : undefined;
    if (e?.hasToolCall) {
      for (const child of childrenByParent.get(id) ?? []) {
        if (child.role === "toolResult" && child.id) {
          if (!removedIds.has(child.id)) {
            removedIds.add(child.id);
            if (child.isMessage) removedMessageCount += 1;
          }
        }
      }
    }
  }

  // Re-parent survivors to nearest surviving ancestor.
  const reparent = new Map<string, string | null>();
  const resolveAncestor = (startParentId: string | null): string | null => {
    let pid = startParentId;
    while (pid !== null && removedIds.has(pid)) {
      const parent = index.byId.get(pid);
      pid = parent ? parent.parentId : null;
    }
    return pid;
  };
  for (const e of index.entries) {
    if (!e.id || removedIds.has(e.id)) continue;
    if (e.parentId !== null && removedIds.has(e.parentId)) {
      reparent.set(e.id, resolveAncestor(e.parentId));
    }
  }

  // Validate: the would-be leaf (last surviving entry in file order) must still
  // reach a root through the re-parented chain.
  let leaf: EntryMeta | null = null;
  for (const e of index.entries) if (e.id && !removedIds.has(e.id)) leaf = e;
  if (leaf) {
    const seen = new Set<string>();
    let cur: EntryMeta | undefined = leaf;
    let reached = false;
    while (cur && cur.id) {
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
      const nextParent: string | null = reparent.has(cur.id) ? reparent.get(cur.id)! : cur.parentId;
      if (nextParent === null) {
        reached = true;
        break;
      }
      cur = removedIds.has(nextParent) ? undefined : index.byId.get(nextParent);
    }
    if (!reached) {
      return {
        ok: false,
        error: "incoherent_result",
        removedIds,
        reparent,
        removedMessageCount,
        totalMessageCount: index.totalMessageCount,
      };
    }
  }

  return {
    ok: true,
    removedIds,
    reparent,
    removedMessageCount,
    totalMessageCount: index.totalMessageCount,
  };
}

/**
 * Apply a delete plan: stream the file line by line (file order, bounded
 * memory), drop removed entries, rewrite parentId for re-parented survivors,
 * temp + atomic rename.
 */
export async function applyDeletePlan(file: string, plan: DeletePlan): Promise<void> {
  const writeTarget = `${file}.tmp.${randomUUID()}`;
  const input = createReadStream(file, { encoding: "utf-8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const out = createWriteStream(writeTarget, { encoding: "utf-8" });
  const outErr = once(out, "error").then(([e]) => {
    throw e;
  });
  outErr.catch(() => {});

  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed: any = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
      const id = typeof parsed?.id === "string" ? parsed.id : null;
      if (id && plan.removedIds.has(id)) continue; // drop removed entry

      let lineToWrite = trimmed;
      if (id && plan.reparent.has(id)) {
        parsed.parentId = plan.reparent.get(id);
        lineToWrite = JSON.stringify(parsed);
      }
      if (!out.write(lineToWrite + "\n")) await once(out, "drain");
    }
    rl.close();
    input.destroy();
    await new Promise<void>((resolve, reject) => {
      out.end((e: Error | null | undefined) => (e ? reject(e) : resolve()));
    });
    await fs.rename(writeTarget, file);
    invalidateSessionTranscriptMutation({ path: file, reason: "rewrite" });
  } catch (err) {
    try {
      rl.close();
      input.destroy();
    } catch {
      /* ignore */
    }
    try {
      out.destroy();
    } catch {
      /* ignore */
    }
    try {
      await fs.unlink(writeTarget);
    } catch {
      /* ignore */
    }
    throw err;
  }
}
