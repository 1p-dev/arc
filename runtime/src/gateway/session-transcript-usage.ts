import fs from "node:fs";
import path from "node:path";
import { deriveSessionTotalTokens, hasNonzeroUsage, normalizeUsage } from "../agents/usage.js";
import { LEGACY_TRANSCRIPT_ONLY_PROVIDER } from "../canon/legacy-names.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { openTranscriptSync } from "../sessions/transcript-file.js";
import { readTranscriptLinesOffLoop } from "../sessions/transcript-line-stream.js";
import { onSessionTranscriptMutation, type SessionTranscriptMutation } from "../sessions/transcript-mutations.js";

/**
 * What a session row reads from a transcript when the session store lacks a
 * figure, without ever holding the event loop for the length of the file.
 *
 * Transcripts on a busy installation pass 250 MB. Reading one whole to fill a
 * row held the gateway for 4 to 7 seconds, and a cache keyed on the file's size
 * never helped the chats that mattered, because a chat being written to never
 * has the same size twice. So the figures are split by what they need:
 *
 *  - The model and the latest token total are the LAST ones written, so they
 *    come from a bounded read of the file's end. When they are not within that
 *    read, the answer goes out without them.
 *  - The token and cost sums need every line. They are kept as a running total
 *    beside the offset it reaches, so an append costs only what was appended.
 *    What is too long for the bounded read is summed off the event loop, one
 *    file at a time, and only for a caller that asks for it (`scan`); until it
 *    is done the answer goes out without the sums, never with a part of them.
 */

/** The most bytes one synchronous read takes, whatever the transcript's size. */
export const USAGE_SYNC_READ_BYTES = 256 * 1024;

/** Bytes kept from just before a running total's offset, to tell an append from a rewrite. */
const ANCHOR_BYTES = 256;

const MAX_USAGE_ENTRIES = 5000;

/** Files waiting for an off-loop sum. Past it a request is dropped; a later listing asks again. */
const MAX_WAITING_SCANS = 64;

const NEWLINE_BYTE = 0x0a;

const log = createSubsystemLogger("gateway/session-transcript-usage");

export type SessionTranscriptUsageSnapshot = {
  modelProvider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  totalTokensFresh?: boolean;
  costUsd?: number;
};

/**
 * How many uncached transcript reads a caller still allows. One listing shares
 * one budget across its rows (`SESSIONS_LIST_USAGE_READS_PER_PAGE`), so the
 * number of transcripts a single call reads is bounded whatever the page.
 */
export type TranscriptReadBudget = { remaining: number };

type UsageTotals = {
  sawUsage: boolean;
  modelProvider?: string;
  model?: string;
  /** A line named both the model and its provider, so neither depends on an earlier line. */
  identityIsWhole: boolean;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
};

/** A running total over `[0, offset)` of one file; `offset` is always the start of a line. */
type RunningTotal = {
  dev: number;
  ino: number;
  offset: number;
  anchor: Buffer;
  totals: UsageTotals;
};

type UsageEntry = {
  /** The last answer, good while the file has this mtime and size. */
  answer?: { mtimeMs: number; size: number; whole: boolean; snapshot: SessionTranscriptUsageSnapshot | null };
  running?: RunningTotal;
};

type UsageScan = { filePath: string; dropped: boolean };

const usageEntries = new Map<string, UsageEntry>();
const waitingScans = new Map<string, UsageScan>();
let activeScan: UsageScan | null = null;
let scanLoop: Promise<void> | null = null;

function resolvePositiveUsageNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function extractTranscriptUsageCost(raw: unknown): number | undefined {
  const total = asRecord(asRecord(raw)?.cost)?.total;
  return isFiniteNumber(total) && total >= 0 ? total : undefined;
}

function newTotals(): UsageTotals {
  return { sawUsage: false, identityIsWhole: false };
}

/** Add one transcript line to the totals. A malformed line adds nothing. */
function addLine(totals: UsageTotals, line: string): void {
  // Everything counted below sits under one of these keys. Most of a large
  // transcript is tool output without any of them, and is never parsed.
  if (
    !line.includes('"usage"') &&
    !line.includes('"model"') &&
    !line.includes('"provider"') &&
    !line.includes('"compaction"')
  ) {
    return;
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(line));
  } catch {
    return;
  }
  if (parsed && parsed.type === "compaction" && !parsed.message) {
    // The last total was the size before this compaction. The record does not
    // say the new size, so there is none until the next turn reports it.
    delete totals.totalTokens;
    return;
  }
  const message = asRecord(parsed?.message);
  if (!parsed || !message) {
    return;
  }
  const role = typeof message.role === "string" ? message.role : undefined;
  if (role && role !== "assistant") {
    return;
  }
  const usageRaw = asRecord(message.usage) ?? asRecord(parsed.usage);
  const usage = normalizeUsage(usageRaw);
  const totalTokens = resolvePositiveUsageNumber(deriveSessionTotalTokens({ usage }));
  const costUsd = extractTranscriptUsageCost(usageRaw);
  const modelProvider =
    typeof message.provider === "string"
      ? message.provider.trim()
      : typeof parsed.provider === "string"
        ? parsed.provider.trim()
        : undefined;
  const model =
    typeof message.model === "string"
      ? message.model.trim()
      : typeof parsed.model === "string"
        ? parsed.model.trim()
        : undefined;
  // An older build stamped its mirrors with the old transcript-only provider.
  const isTranscriptOnlyProvider = modelProvider === "player-one" || modelProvider === LEGACY_TRANSCRIPT_ONLY_PROVIDER;
  const isDeliveryMirror = isTranscriptOnlyProvider && model === "delivery-mirror";
  const isPlaceholderModel =
    isDeliveryMirror || (isTranscriptOnlyProvider && (model === "acp-runtime" || model === "gateway-injected"));
  const hasMeaningfulUsage = hasNonzeroUsage(usage) || totalTokens !== undefined || costUsd !== undefined;
  const hasModelIdentity = Boolean(!isPlaceholderModel && (modelProvider || model));
  if (!hasMeaningfulUsage && !hasModelIdentity) {
    return;
  }

  totals.sawUsage = true;
  if (!isPlaceholderModel) {
    if (model) {
      if (modelProvider) {
        totals.modelProvider = modelProvider;
        totals.identityIsWhole = true;
      } else if (model !== totals.model) {
        delete totals.modelProvider;
      }
      totals.model = model;
    } else if (modelProvider) {
      totals.modelProvider = modelProvider;
    }
  }
  if (isFiniteNumber(usage?.input)) {
    totals.inputTokens = (totals.inputTokens ?? 0) + usage.input; // secret-scan-ok: usage count
  }
  if (isFiniteNumber(usage?.output)) {
    totals.outputTokens = (totals.outputTokens ?? 0) + usage.output; // secret-scan-ok: usage count
  }
  if (isFiniteNumber(usage?.cacheRead)) {
    totals.cacheRead = (totals.cacheRead ?? 0) + usage.cacheRead;
  }
  if (isFiniteNumber(usage?.cacheWrite)) {
    totals.cacheWrite = (totals.cacheWrite ?? 0) + usage.cacheWrite;
  }
  if (totalTokens !== undefined) {
    totals.totalTokens = totalTokens;
  }
  if (costUsd !== undefined) {
    totals.costUsd = (totals.costUsd ?? 0) + costUsd;
  }
}

function addLines(totals: UsageTotals, text: string): void {
  for (const line of text.split("\n")) {
    addLine(totals, line);
  }
}

/** The answer from totals over the whole file. */
function wholeSnapshot(totals: UsageTotals): SessionTranscriptUsageSnapshot | null {
  if (!totals.sawUsage) {
    return null;
  }
  const { sawUsage: _sawUsage, identityIsWhole: _identityIsWhole, ...figures } = totals;
  return { ...figures, ...(figures.totalTokens !== undefined ? { totalTokensFresh: true } : {}) };
}

/** The answer from the end of the file only: the last model and total, and no sum. */
function tailSnapshot(totals: UsageTotals): SessionTranscriptUsageSnapshot | null {
  const snapshot: SessionTranscriptUsageSnapshot = {
    ...(totals.identityIsWhole ? { modelProvider: totals.modelProvider, model: totals.model } : {}),
    ...(totals.totalTokens !== undefined ? { totalTokens: totals.totalTokens, totalTokensFresh: true } : {}),
  };
  return Object.keys(snapshot).length > 0 ? snapshot : null;
}

function readRange(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const bytesRead = fs.readSync(fd, buffer, filled, length - filled, start + filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

function endsAtAnchor(fd: number, offset: number, anchor: Buffer): boolean {
  return anchor.length <= offset && readRange(fd, offset - anchor.length, anchor.length).equals(anchor);
}

/**
 * Whether the total still describes the start of this file. A replaced file has
 * another inode, a truncated one is shorter than the total reaches, and a file
 * rewritten in place has other bytes where the total ended.
 */
function stillDescribes(running: RunningTotal, fd: number, stat: fs.Stats): boolean {
  return (
    running.dev === stat.dev &&
    running.ino === stat.ino &&
    running.offset <= stat.size &&
    endsAtAnchor(fd, running.offset, running.anchor)
  );
}

function anchorOf(bytes: Buffer): Buffer {
  // A copy outside Node's shared pool: a view would keep the whole read alive,
  // and a pooled copy the 8 KB block it was cut from.
  const last = bytes.subarray(Math.max(0, bytes.length - ANCHOR_BYTES));
  const anchor = Buffer.allocUnsafeSlow(last.length);
  last.copy(anchor);
  return anchor;
}

/** Bring the running total up to the end of the file and answer from it, in one bounded read. */
function readToEnd(entry: UsageEntry, fd: number, stat: fs.Stats): SessionTranscriptUsageSnapshot | null {
  const from = entry.running?.offset ?? 0;
  const bytes = readRange(fd, from, stat.size - from);
  const totals = entry.running ? { ...entry.running.totals } : newTotals();
  const lineEnd = bytes.lastIndexOf(NEWLINE_BYTE) + 1;
  if (lineEnd > 0) {
    addLines(totals, bytes.toString("utf-8", 0, lineEnd));
    entry.running = {
      dev: stat.dev,
      ino: stat.ino,
      offset: from + lineEnd,
      anchor: anchorOf(bytes.subarray(0, lineEnd)),
      totals: { ...totals },
    };
  }
  // A last line without its newline counts in this answer, and not in the
  // running total, which would otherwise count it again once it is finished.
  addLine(totals, bytes.toString("utf-8", lineEnd));
  return wholeSnapshot(totals);
}

function readTail(fd: number, stat: fs.Stats): SessionTranscriptUsageSnapshot | null {
  const bytes = readRange(fd, stat.size - USAGE_SYNC_READ_BYTES, USAGE_SYNC_READ_BYTES);
  const firstLineEnd = bytes.indexOf(NEWLINE_BYTE);
  if (firstLineEnd === -1) {
    return null;
  }
  const totals = newTotals();
  addLines(totals, bytes.toString("utf-8", firstLineEnd + 1));
  return tailSnapshot(totals);
}

function touchEntry(key: string): UsageEntry {
  const entry = usageEntries.get(key) ?? {};
  usageEntries.delete(key);
  usageEntries.set(key, entry);
  while (usageEntries.size > MAX_USAGE_ENTRIES) {
    const oldestKey = usageEntries.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    usageEntries.delete(oldestKey);
  }
  return entry;
}

/** Drop what is known of a transcript this process rewrote, and any sum in progress over it. */
function forgetRewritten(mutation: SessionTranscriptMutation): void {
  if (mutation.kind === "append") {
    return;
  }
  if (
    mutation.kind === "invalidate" &&
    // These say the writer lost track of an append, not that written lines
    // changed; the anchor check covers the file itself.
    (mutation.reason === "writer_gap" || mutation.reason === "unseeded_append" || mutation.reason === "evicted")
  ) {
    return;
  }
  usageEntries.delete(mutation.path);
  if (activeScan?.filePath === mutation.path) {
    activeScan.dropped = true;
  }
}

onSessionTranscriptMutation(forgetRewritten);

async function sumOffLoop(scan: UsageScan): Promise<void> {
  const { filePath } = scan;
  let start: RunningTotal | undefined;
  let fd = openTranscriptSync(filePath);
  let before: fs.Stats;
  try {
    before = fs.fstatSync(fd);
    const running = usageEntries.get(filePath)?.running;
    start = running && stillDescribes(running, fd, before) ? running : undefined;
  } finally {
    fs.closeSync(fd);
  }

  const startOffset = start?.offset ?? 0;
  const totals = start ? { ...start.totals } : newTotals();
  // Held back one line: the last one may still be being written.
  let held: string | undefined;
  let lastWhole: string | undefined;
  const result = await readTranscriptLinesOffLoop(
    filePath,
    (line) => {
      if (held !== undefined) {
        addLine(totals, held);
        lastWhole = held;
      }
      held = line;
    },
    { startOffset },
  );
  let offset = startOffset + result.bytesRead;
  if (held !== undefined) {
    if (result.endsWithNewline) {
      addLine(totals, held);
      lastWhole = held;
    } else {
      offset -= Buffer.byteLength(held);
    }
  }
  if (lastWhole === undefined || scan.dropped) {
    return;
  }

  const anchor = anchorOf(Buffer.from(`${lastWhole.slice(-ANCHOR_BYTES)}\n`));
  fd = openTranscriptSync(filePath);
  try {
    const after = fs.fstatSync(fd);
    const next: RunningTotal = { dev: before.dev, ino: before.ino, offset, anchor, totals };
    // The read spanned many turns of the loop. Keep it only for a file that was
    // appended to under it, not one that was rewritten.
    if (stillDescribes(next, fd, after) && (!start || endsAtAnchor(fd, start.offset, start.anchor))) {
      touchEntry(filePath).running = next;
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function runWaitingScans(): Promise<void> {
  for (;;) {
    // Before the first file as well, so the caller's row goes out first.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const next = waitingScans.values().next().value;
    if (!next) {
      return;
    }
    waitingScans.delete(next.filePath);
    activeScan = next;
    try {
      await sumOffLoop(next);
    } catch (err) {
      // Gone or unreadable. The rows keep their stored figures, and a later
      // listing asks again.
      log.debug(`usage sum failed: ${err instanceof Error ? err.name : "unknown error"}`);
    } finally {
      activeScan = null;
    }
  }
}

function requestScan(filePath: string): void {
  if (waitingScans.has(filePath) || activeScan?.filePath === filePath || waitingScans.size >= MAX_WAITING_SCANS) {
    return;
  }
  waitingScans.set(filePath, { filePath, dropped: false });
  scanLoop ??= runWaitingScans().finally(() => {
    scanLoop = null;
  });
}

/**
 * The usage figures of one transcript. Reads at most `USAGE_SYNC_READ_BYTES`
 * plus an anchor, whatever the file's size; an unchanged file is not read.
 *
 * `scan` lets a file whose sums are out of reach of that read be summed off the
 * event loop, for a later call to answer from. Only a caller that needs the
 * sums and runs on demand should pass it: a broadcast that fires on every turn
 * must not.
 */
export function readTranscriptUsage(
  transcriptPath: string,
  options?: { budget?: TranscriptReadBudget; scan?: boolean },
): SessionTranscriptUsageSnapshot | null {
  const filePath = path.resolve(transcriptPath);
  const fd = openTranscriptSync(filePath);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) {
      return null;
    }
    const entry = touchEntry(filePath);
    const known = entry.answer;
    const isCurrent = known !== undefined && known.mtimeMs === stat.mtimeMs && known.size === stat.size;
    if (known && isCurrent && known.whole) {
      return known.snapshot ? { ...known.snapshot } : null;
    }

    if (entry.running && !stillDescribes(entry.running, fd, stat)) {
      delete entry.running;
    }
    const whole = stat.size - (entry.running?.offset ?? 0) <= USAGE_SYNC_READ_BYTES;
    if (known && isCurrent && !whole) {
      if (options?.scan) {
        requestScan(filePath);
      }
      return known.snapshot ? { ...known.snapshot } : null;
    }

    // Spent: answer "unknown" rather than read. Nothing is cached, so a later
    // call with budget left reads this file then.
    const budget = options?.budget;
    if (budget) {
      if (budget.remaining <= 0) {
        return null;
      }
      budget.remaining -= 1;
    }
    if (!whole && options?.scan) {
      requestScan(filePath);
    }
    const snapshot = whole ? readToEnd(entry, fd, stat) : readTail(fd, stat);
    entry.answer = { mtimeMs: stat.mtimeMs, size: stat.size, whole, snapshot };
    return snapshot ? { ...snapshot } : null;
  } finally {
    fs.closeSync(fd);
  }
}

export function clearTranscriptUsageForTests(): void {
  usageEntries.clear();
  waitingScans.clear();
  if (activeScan) {
    activeScan.dropped = true;
  }
}

/** Resolves once no off-loop sum is waiting or running. */
export async function transcriptUsageScansSettledForTests(): Promise<void> {
  while (scanLoop) {
    await scanLoop;
  }
}
