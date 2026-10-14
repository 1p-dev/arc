import fs from "node:fs";
import path from "node:path";
import { playerOneStatePath } from "../canon/paths.js";

/**
 * When this instance stopped writing the inbound media note into the sender's
 * message.
 *
 * Until 2026-10-01 the runtime wrote `[media attached: ...]` and the reply hint
 * at the head of a channel message, and the web chat now reads those old rows
 * back as the caption and the files (`gateway/chat-sanitize.ts`). Text alone
 * cannot tell such a row from one an outside sender typed in the same shape, and
 * reading theirs back would hide their words from the operator while the model
 * reads all of it. So only a row written BEFORE this runtime first started is
 * read back: the gateway records that moment once, at its first boot, before any
 * channel can deliver a message, and never moves it. A row's timestamp is the
 * runtime's own clock at the time it was stored, never the sender's.
 *
 * Fails closed: with nothing recorded, nothing is read back and every row shows
 * as stored.
 */

/**
 * Which read-back a cut-over gates. `note`: the inbound media note at the head
 * of the message (2026-10-01, `[media attached: ...]`). `context`: what the
 * media understanding pass wrote after the sender's words (a document's text
 * as `<file>` blocks), and the channel placeholder a manifest made redundant,
 * which rows kept until the same day's later change. `voice`: the channel's
 * envelope and placeholder that a transcribed channel voice note's message
 * kept after its transcript (2026-10-02). `system-events`: the queued system
 * events drained at the head of the message as `System: ...` lines
 * (2026-10-02). Each is recorded once, at the first start of the code that
 * stopped writing it.
 */
export type ReadBackCutover = "note" | "context" | "voice" | "system-events";

const CUTOVER_FILES: Record<ReadBackCutover, string> = {
  note: "inbound-media-note-cutover.json",
  context: "inbound-media-context-cutover.json",
  voice: "inbound-media-voice-cutover.json",
  "system-events": "system-events-prefix-cutover.json",
};

const cache = new Map<string, number | null>();

function cutoverPath(kind: ReadBackCutover = "note"): string {
  return playerOneStatePath(CUTOVER_FILES[kind]);
}

/**
 * Record the cut-over as `now`, unless one is already recorded. Called once per
 * gateway start, before channels start; the first call on an instance wins and
 * later ones change nothing. Never throws: a failed write leaves the read-back
 * off, which only costs old rows their tidy display.
 */
export function recordInboundMediaNoteCutover(now: number = Date.now(), kind: ReadBackCutover = "note"): void {
  const file = cutoverPath(kind);
  cache.delete(file);
  if (fs.existsSync(file)) {
    return;
  }
  const temp = `${file}.${process.pid}.${now}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify({ cutoverAt: now })}\n`, { mode: 0o600 });
    // A hard link refuses to replace an existing file, so the first writer wins
    // and a reader never sees a half-written one.
    fs.linkSync(temp, file);
  } catch {
    // Recorded by someone else in between, or not writable: either way the
    // value on disk, if any, is the one that counts.
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** The recorded cut-over in epoch milliseconds, or undefined when none is recorded. */
export function readInboundMediaNoteCutover(kind: ReadBackCutover = "note"): number | undefined {
  const file = cutoverPath(kind);
  if (cache.has(file)) {
    return cache.get(file) ?? undefined;
  }
  let value: number | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { cutoverAt?: unknown };
    if (typeof parsed.cutoverAt === "number" && Number.isSafeInteger(parsed.cutoverAt) && parsed.cutoverAt > 0) {
      value = parsed.cutoverAt;
    }
  } catch {
    value = null;
  }
  // A missing file is not cached: the gateway records it at boot, after a
  // reader in the same process may already have looked.
  if (value !== null) {
    cache.set(file, value);
  }
  return value ?? undefined;
}
