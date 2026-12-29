/**
 * The words of a stopped reply, from the stop until the transcript holds them.
 *
 * The runtime announces a stop first and writes the words down as the run winds down. Between the two the page keeps
 * what was on screen, or the chat gets shorter for a moment and somebody reading in the reply loses their place.
 *
 * Each kept reply has a stretch of the transcript that is its own: from the start of the turn it answered to the notice
 * of the stop, or to the next person's message. Only rows in that stretch count as its saved words, so an earlier reply
 * or another stop with the same words never stands in for it.
 */
import { isPersonRow } from "@/lib/interruption-row";
import { mergeLiveReply } from "@/lib/live-reply-merge";
import {
  isExecResumeEntry,
  maxTranscriptSeqOf,
  type ChatContentBlock,
  type RawChatMessage,
} from "@/lib/message-converter";
import { isOverlayDurable } from "@/lib/overlay-durable";

export interface StoppedReply {
  /** The reply as it was on screen, no longer marked as live. */
  message: RawChatMessage;
  /** The transcript position the turn starts after, or the one before the first loaded row; 0 is the start of the chat. */
  afterSeq: number;
  /** The send the turn answers, when its own row had not landed at the stop: the turn starts after that row. */
  turnClientId?: string;
  /** The highest position the page knew at the stop. A row above it was written since. */
  knownSeq: number;
  /** The transcript has held the words. It is not drawn again, though it still marks its stretch for a later stop. */
  saved: boolean;
}

type Stretch = { start: number; end: number; closed: boolean; notice: boolean };

const blocksOf = (row: Pick<RawChatMessage, "content">): ChatContentBlock[] =>
  typeof row.content === "string"
    ? [{ type: "text", text: row.content }]
    : Array.isArray(row.content) ? row.content : [];

const textOf = (row: Pick<RawChatMessage, "content">): string =>
  blocksOf(row).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");

const isStoppedRow = (row: RawChatMessage): boolean => row.failedAttempt?.reason === "aborted";

const isStopNotice = (row: RawChatMessage): boolean => row.system?.type === "abort";

/** The index of the last row that `matches`, or -1. (`findLastIndex` is not in the UI's TypeScript library setting.) */
function lastIndexOf(rows: readonly RawChatMessage[], matches: (row: RawChatMessage) => boolean): number {
  for (let i = rows.length - 1; i >= 0; i -= 1) if (matches(rows[i])) return i;
  return -1;
}

const seqOf = (row: RawChatMessage): number => maxTranscriptSeqOf([row]);

/** The lowest position among the rows, the hidden ones they stand for included; 0 when none has one. */
function lowestSeqOf(rows: readonly RawChatMessage[]): number {
  let lowest = 0;
  for (const row of rows) {
    for (const seq of [...(row.coveredSeqs ?? []), ...(row.transcriptSeqs ?? [])]) {
      if (seq > 0 && (lowest === 0 || seq < lowest)) lowest = seq;
    }
  }
  return lowest;
}

/** A message the agent answers. Its own message to a teammate is stored the same way and belongs to the running turn. */
const isAskingRow = (row: RawChatMessage): boolean => isPersonRow(row) && row.teamChat?.direction !== "outgoing";

const startsTurn = (row: RawChatMessage): boolean =>
  isAskingRow(row) || isStopNotice(row) || (row.role === "system" && !isExecResumeEntry(row));

/**
 * What to keep of the reply on screen at a stop, or null when there is nothing a person could be reading: no words yet,
 * only thinking, or only a tool call that had not finished. The saved row draws nothing for those either. Null too when
 * the stopped row came before the news of the stop: the transcript has the reply.
 */
export function captureStoppedReply(params: {
  shown: RawChatMessage | null;
  rows: readonly RawChatMessage[];
  /** The send being answered, while the transcript does not have its row. */
  pendingSendId?: string;
}): StoppedReply | null {
  const { shown, rows, pendingSendId } = params;
  if (!shown) return null;
  if (!textOf(shown).trim() && !blocksOf(shown).some((block) => block.type === "tool_result")) return null;
  const lowest = lowestSeqOf(rows);
  // A transcript without positions gives no way to tell this turn's rows from an earlier turn's.
  if (rows.length > 0 && lowest === 0) return null;
  const turnStart = rows[lastIndexOf(rows, (row) => startsTurn(row) && seqOf(row) > 0)];
  // A turn longer than the loaded window starts, as far as the page can tell, with the first row it holds.
  const afterSeq = turnStart ? seqOf(turnStart) : Math.max(0, lowest - 1);
  const lastReply = lastIndexOf(rows, (row) => row.role === "assistant" && !row.system);
  if (!pendingSendId && lastReply > lastIndexOf(rows, startsTurn) && isStoppedRow(rows[lastReply])) return null;
  return {
    message: { ...shown, liveTail: undefined },
    afterSeq,
    ...(pendingSendId ? { turnClientId: pendingSendId } : {}),
    knownSeq: maxTranscriptSeqOf(rows),
    saved: false,
  };
}

/** Where the turn's own rows start, or -1 while the row that says so is not among `rows`. */
function turnStartIndex(rows: readonly RawChatMessage[], reply: StoppedReply): number {
  const { afterSeq, turnClientId } = reply;
  if (turnClientId) {
    const own = rows.findIndex((row) => row.clientId === turnClientId && isPersonRow(row));
    if (own >= 0) return own + 1;
    // A hidden send draws no row; its id is carried by the first row after it.
    return rows.findIndex((row) => row.coveredClientIds?.includes(turnClientId));
  }
  const last = lastIndexOf(rows, (row) => seqOf(row) > 0 && seqOf(row) <= afterSeq);
  if (last >= 0) return last + 1;
  // The rows before the turn are not loaded. Its end is, unless the first row here came after all the page knew then.
  return lowestSeqOf(rows) > reply.knownSeq + 1 ? -1 : 0;
}

/** The reply with its turn's start as a position, once the send's own row has one: that row can leave the window. */
function withTurnPlaced(rows: readonly RawChatMessage[], reply: StoppedReply): StoppedReply {
  const { turnClientId, ...rest } = reply;
  const start = turnClientId ? turnStartIndex(rows, reply) : -1;
  if (start < 0) return reply;
  const own = rows[start - 1]?.clientId === turnClientId ? rows[start - 1] : null;
  const seq = own ? seqOf(own) : lowestSeqOf([rows[start]]);
  if (seq === 0) return reply;
  return { ...rest, afterSeq: own ? seq : seq - 1, knownSeq: Math.max(rest.knownSeq, seq) };
}

/** Whether the stopped row with the reply's words comes below the message at `at`, before any notice of a stop. */
function wordsLandBelow(rows: readonly RawChatMessage[], reply: StoppedReply, at: number): boolean {
  const text = textOf(reply.message).trim();
  if (!text || seqOf(rows[at]) <= reply.knownSeq) return false;
  for (let i = at + 1; i < rows.length && !isStopNotice(rows[i]); i += 1) {
    if (isStoppedRow(rows[i]) && textOf(rows[i]).includes(text)) return true;
  }
  return false;
}

/**
 * The reply's own stretch, starting no earlier than `from`, where the stretch of the stop before it ended. A message can
 * be written down between the stop and the words; `newest`, the last stop made, then finds its words below it. An
 * earlier stop does not look there, since what it would find is the later stop's.
 */
function stretchOf(rows: readonly RawChatMessage[], reply: StoppedReply, from: number, newest: boolean): Stretch | null {
  const turnStart = turnStartIndex(rows, reply);
  if (turnStart < 0) return null;
  const start = Math.max(turnStart, from);
  for (let i = start; i < rows.length; i += 1) {
    const notice = isStopNotice(rows[i]);
    if (!notice && !isAskingRow(rows[i])) continue;
    if (!notice && newest && wordsLandBelow(rows, reply, i)) continue;
    return { start, end: i, closed: true, notice };
  }
  return { start, end: rows.length, closed: false, notice: false };
}

function isSaved(reply: StoppedReply, rows: readonly RawChatMessage[], { start, end, notice }: Stretch): boolean {
  const own = rows.slice(start, end);
  const blocks = blocksOf(reply.message);
  // The transcript may trim what the stream ended on.
  const text = textOf(reply.message).trim();
  const finished = new Set(blocks.flatMap((block) => (block.type === "tool_result" ? [block.tool_use_id] : [])));
  const tools = blocks.flatMap((block) =>
    block.type === "tool_use" && block.id ? [{ toolCallId: block.id, done: finished.has(block.id) }] : [],
  );
  const written = own.filter((row) => row.role === "assistant" && seqOf(row) > reply.knownSeq);
  // The words can be saved in another form than they were shown in. The run's own stopped row, or a reply written since
  // with the notice after it, is then the sign.
  const holdsWords = (from: number) => isOverlayDurable({ text, reasoning: "", tools: [] }, rows.slice(from, end));
  // An entry the runtime writes in the middle of a turn starts a stretch, and the words can be above it. They count once
  // the notice has come, when nothing more is written of this stop.
  const sinceMessage = () => lastIndexOf(rows.slice(0, start), (row) => isAskingRow(row) || isStopNotice(row)) + 1;
  const wordsSaved =
    holdsWords(start) ||
    (notice && holdsWords(sinceMessage())) ||
    written.some((row) => textOf(row).trim() !== "" && (notice || isStoppedRow(row)));
  const toolsSaved =
    notice || written.some(isStoppedRow) || isOverlayDurable({ text: "", reasoning: "", tools }, own);
  return wordsSaved && toolsSaved;
}

/** Walks the stops in the order they were made, each with its own stretch. */
function* stretches(rows: readonly RawChatMessage[], replies: readonly StoppedReply[]) {
  let from = 0;
  for (const reply of replies) {
    const stretch = stretchOf(rows, reply, from, reply === replies[replies.length - 1]);
    if (stretch) from = stretch.notice ? stretch.end + 1 : stretch.end;
    const saved = reply.saved || (stretch !== null && isSaved(reply, rows, stretch));
    yield { reply, stretch, saved };
  }
}

/** The timeline with every kept reply that is not saved yet in its place. The same array when there is none to draw. */
export function drawStoppedReplies(rows: RawChatMessage[], replies: readonly StoppedReply[]): RawChatMessage[] {
  const drawn: RawChatMessage[] = [];
  let copied = 0;
  let any = false;
  for (const { reply, stretch, saved } of stretches(rows, replies)) {
    // The place it had is no longer loaded: nobody is reading there.
    if (saved || (!stretch && !reply.turnClientId)) continue;
    // The send it answers has no row yet: the reply stands last, as it did while it ran.
    const { start, end } = stretch ?? { start: rows.length, end: rows.length };
    if (start < copied) continue;
    any = true;
    drawn.push(...rows.slice(copied, start), ...mergeLiveReply(rows.slice(start, end), reply.message, { live: false }));
    copied = end;
  }
  return any ? [...drawn, ...rows.slice(copied)] : rows;
}

const NONE: readonly StoppedReply[] = [];

/**
 * The stops still to remember now that the transcript holds `rows`. A saved one is marked, so its words are not drawn
 * again when its rows leave the loaded window. The stops are forgotten together, once each is saved and its stretch has
 * ended: until then a later stop needs the earlier ones to find its own rows. The same array when nothing changed.
 */
export function settleStoppedReplies(
  rows: readonly RawChatMessage[],
  replies: readonly StoppedReply[],
): readonly StoppedReply[] {
  if (replies.length === 0) return replies;
  let changed = false;
  let open = false;
  const next: StoppedReply[] = [];
  for (const { reply, stretch, saved } of stretches(rows, replies)) {
    if (!saved || (stretch !== null && !stretch.closed)) open = true;
    const placed = withTurnPlaced(rows, reply);
    const settled = saved === reply.saved ? placed : { ...placed, saved };
    if (settled !== reply) changed = true;
    next.push(settled);
  }
  if (!open) return NONE;
  return changed ? next : replies;
}

/**
 * Where a message sent after `reply` was stopped goes, given the place `at` it was sent from: under the rows of the
 * stopped turn, which can land after the send, up to and with the notice of the stop.
 */
export function indexBelowStoppedReply(rows: readonly RawChatMessage[], at: number, reply: StoppedReply): number {
  const start = turnStartIndex(rows, reply);
  if (start < 0) return at;
  for (let i = start; i < rows.length; i += 1) {
    if (isStopNotice(rows[i])) return Math.max(at, i + 1);
    if (isAskingRow(rows[i])) return Math.max(at, i);
  }
  return rows.length;
}
