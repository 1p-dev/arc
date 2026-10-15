import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { resetSessionTranscriptSeqSeedCacheForTest } from "../sessions/transcript-seq.js";
import { appendSystemEntryToTranscript } from "./system-entry.js";
import { prepareTranscriptForSystemEntryAppend } from "./transcript-warm.js";

/**
 * The 0.3.194 block, at the tenant's shape.
 *
 * One resource-pressure notice on the operator's main session cost 9016 ms cold
 * and 1696 ms warm inside a single macrotask, because `appendSystemEntry` opens
 * a `SessionManager` and pi's constructor parses the WHOLE transcript
 * synchronously (`loadEntriesFromFile`), and the sequence tracker then reads and
 * parses it a second time to seed its raw sequence. The 194 lane paid the READ
 * asynchronously; the two parses stayed on the loop.
 *
 * The measure is the one production uses (`infra/event-loop-monitor.ts`): a
 * `setInterval` cannot fire while the loop is blocked, so the gap between its
 * ticks beyond the interval IS the block.
 *
 * The notices reach this through `appendSystemEntryInSessionLane`, whose two
 * steps are `prepareTranscriptForSystemEntryAppend` and then the writer, so both
 * are measured together: moving work from one to the other would prove nothing.
 *
 * HOW THE TIMING IS ASSERTED, and why not in milliseconds. The first version of
 * this case demanded an absolute worst gap under 50 ms. That is a statement
 * about how quiet the machine is, not about the append: on this box, which runs
 * several lanes at once, it failed about one run in three, and it was the one
 * non-box-local red of the 0.3.195 memory-ceiling gate with the product path
 * untouched. So the tail path is now measured against a CONTROL taken on the
 * same box moments later -- the full `SessionManager` path, which a synchronous
 * caller with a cold seed still takes -- on a copy of the same fixture. Load
 * slows both arms, so the ratio survives what a millisecond bound cannot, and
 * the control must clear a floor of its own or the comparison would mean
 * nothing. The property is pinned a second time with no clock in it at all:
 * the bounded writer reads its two scan windows and never the file.
 */

const MB = 1024 * 1024;
/** The tenant's main transcript was modelled at ~60 MB; 48 MB is the 194 lane's fixture. */
const TRANSCRIPT_BYTES = 48 * MB;
/**
 * The full path must really block in the same conditions, or a box on which
 * nothing blocks at all would satisfy the ratio below by doing nothing.
 */
const CONTROL_FLOOR_MS = 50;
/** How many times better than the full path beside it the tail path must be. */
const TAIL_MARGIN = 4;
/**
 * What the bounded writer may read for one keyless append: a 64 KB header scan,
 * a 128 KB tail window, one byte for the line terminator. A notice carrying an
 * idempotency key adds one more bounded tail read (1 MB) before any of it.
 */
const TAIL_READ_CEILING_BYTES = 1 * MB;

/**
 * tmpfs when the box has room on it: 48 MB on the disk dominates the measurement
 * the fixture is here to make. The source and one case's copy need about three
 * times the fixture, more than the 64 MB of /dev/shm a Docker container gets
 * by default, as the self-hosted battery runners did at first (2026-10-15).
 */
function scratchBase(): string {
  try {
    const { bavail, bsize } = fs.statfsSync("/dev/shm");
    if (bavail * bsize >= 3 * TRANSCRIPT_BYTES) {
      return "/dev/shm";
    }
  } catch {
    // no /dev/shm
  }
  return os.tmpdir();
}

function startLoopLagProbe(checkMs = 10): { worst: () => number; ticks: () => number; stop: () => void } {
  let worst = 0;
  let ticks = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - checkMs;
    last = now;
    ticks += 1;
    if (lag > worst) {
      worst = lag;
    }
  }, checkMs);
  return { worst: () => worst, ticks: () => ticks, stop: () => clearInterval(handle) };
}

/** Wait on real timers without occupying the loop, so the probe can tick. */
function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The margins, on every run rather than only on a red one.
 *
 * These cases assert a RATIO between two arms measured on the same box moments
 * apart, so the numbers behind the ratio are the whole record of how close a run
 * came. The console does not carry them: vitest buffers a file's console output
 * and prints it only when the file FAILS, which is measured, documented and
 * worked around the same way in `concurrency-readiness.e2e.test.ts`. fd 1 is not
 * buffered.
 */
function report(line: string): void {
  fs.writeSync(1, `${line}\n`);
}

/**
 * Bytes this process has read, counted by the kernel: every read syscall,
 * including the ones pi makes inside the dependency, which no wrapper we could
 * put around our own `fs` calls would ever see. Linux only -- the case that
 * uses it skips where the counter is absent.
 */
function charsRead(): number | undefined {
  try {
    const match = /^rchar:\s*(\d+)$/m.exec(fs.readFileSync("/proc/self/io", "utf8"));
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

const HAS_KERNEL_IO_COUNTER = charsRead() !== undefined;

function hexId(index: number): string {
  return index.toString(16).padStart(8, "0");
}

/** Pi's short entry ids; the tail writer uses pi's own long fallback instead. */
const PI_SHORT_ID = /^[0-9a-f]{8}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A real pi session file: a v3 header, then a chained parentId tree with both
 * roles present, so `SessionManager.open` treats it exactly as it treats the
 * tenant's -- flushed, assistant-bearing, no migration.
 */
function writeTranscript(
  file: string,
  targetBytes: number,
  options?: { version?: number },
): { entryCount: number; lastEntryId: string } {
  const handle = fs.openSync(file, "w");
  let written = 0;
  let entryCount = 0;
  let lastEntryId = "";
  try {
    const header = `${JSON.stringify({
      type: "session",
      version: options?.version ?? 3,
      id: "00000000-0000-4000-8000-000000000000",
      timestamp: new Date(0).toISOString(),
      cwd: path.dirname(file),
    })}\n`;
    fs.writeSync(handle, header);
    written += Buffer.byteLength(header);

    let parentId: string | null = null;
    let block = "";
    while (written < targetBytes) {
      entryCount += 1;
      const id = hexId(entryCount);
      const line = `${JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date(entryCount * 1000).toISOString(),
        message: {
          role: entryCount % 2 === 0 ? "assistant" : "user",
          content: [{ type: "text", text: "x".repeat(880) }],
        },
      })}\n`;
      parentId = id;
      lastEntryId = id;
      block += line;
      written += Buffer.byteLength(line);
      if (block.length > 4 * MB) {
        fs.writeSync(handle, block);
        block = "";
      }
    }
    if (block) {
      fs.writeSync(handle, block);
    }
  } finally {
    fs.closeSync(handle);
  }
  return { entryCount, lastEntryId };
}

describe("appendSystemEntryToTranscript on a large transcript", () => {
  let fixtureRoot: string;
  let source: string;
  let sourceBytes: number;
  let fixture: { entryCount: number; lastEntryId: string };
  let root: string;
  let scratch: string;
  let updates: SessionTranscriptUpdate[];
  let unsubscribe: () => void;

  beforeAll(() => {
    // No case mutates the source -- every one works on its own copy -- so it is
    // written once for the file, not once per case.
    scratch = scratchBase();
    fixtureRoot = fs.mkdtempSync(path.join(scratch, "system-entry-block-source-"));
    source = path.join(fixtureRoot, "source.jsonl");
    fixture = writeTranscript(source, TRANSCRIPT_BYTES);
    sourceBytes = fs.statSync(source).size;
  });

  afterAll(() => {
    try {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(scratch, "system-entry-block-"));
    resetSessionTranscriptSeqSeedCacheForTest();
    updates = [];
    unsubscribe = onSessionTranscriptUpdate((update) => {
      updates.push(update);
    });
  });

  afterEach(() => {
    unsubscribe();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  /** A path this process has never written to: no seed cache, no mutation state. */
  function freshCopy(name: string, from = source): string {
    const target = path.join(root, name);
    fs.copyFileSync(from, target);
    return target;
  }

  /**
   * The same fixture, one line longer, and that line is a JSON scalar.
   *
   * THIS is the control now, and it had to change: the control used to be a
   * cold sequence seed, because a cold seed sent the writer down the full
   * `SessionManager` path. It no longer does -- that was the 0.3.196 defect and
   * this lane's fix -- so a cold-seed arm would measure the tail path twice and
   * agree with itself. A scalar tail line is a shape the bounded writer cannot
   * mirror safely (`unparseable_tail_entry`), so it refuses on the merits and
   * the whole file is parsed, at exactly the fixture's size, with no migration
   * or rewrite to muddy what is being timed.
   */
  function wholeFileControlCopy(name: string): string {
    const target = freshCopy(name);
    fs.appendFileSync(target, "42\n");
    return target;
  }

  function notice(file: string, text: string, idempotencyKey?: string) {
    return appendSystemEntryToTranscript({
      transcriptPath: file,
      type: "resource-pressure",
      text,
      severity: "warn",
      rollupKey: "resource-pressure",
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }

  it("appends one notice without blocking the event loop, cold and warm", async () => {
    const file = freshCopy("cold.jsonl");

    // Cold: nothing about this file is known to the process, which is the state
    // the first notice after a restart finds.
    const coldProbe = startLoopLagProbe();
    await idle(60);
    await prepareTranscriptForSystemEntryAppend(file);
    const cold = notice(file, "memory pressure ok -> elevated", "resource-pressure:1:notify:elevated");
    await idle(60);
    coldProbe.stop();

    // Warm: the second notice of the same tick, 1.7 s apart on the tenant.
    const warmProbe = startLoopLagProbe();
    await idle(60);
    await prepareTranscriptForSystemEntryAppend(file);
    const warm = notice(file, "posture normal -> conserve", "resource-governor:2:conserve");
    await idle(60);
    warmProbe.stop();

    // THE CONTROL, taken last so its own heap churn cannot inflate the arms
    // above it: one notice on a copy of the same fixture that the bounded writer
    // must refuse. That is the product's full `SessionManager` path -- the parse
    // this change exists to keep off the loop -- measured on this box in these
    // conditions rather than assumed to cost a particular number of
    // milliseconds.
    const controlFile = wholeFileControlCopy("control.jsonl");
    const controlProbe = startLoopLagProbe();
    await idle(60);
    const control = notice(controlFile, "control notice");
    await idle(60);
    controlProbe.stop();

    report(
      `[append-block] cold worst=${coldProbe.worst()}ms ticks=${coldProbe.ticks()} warm worst=${warmProbe.worst()}ms ticks=${warmProbe.ticks()} control worst=${controlProbe.worst()}ms ticks=${controlProbe.ticks()}`,
    );

    expect(cold.ok).toBe(true);
    expect(warm.ok).toBe(true);
    expect(control.ok).toBe(true);
    // Both notices went through the bounded tail writer; the control did not,
    // which is what makes it the control and not a second sample.
    expect(cold.messageId).toMatch(UUID);
    expect(warm.messageId).toMatch(UUID);
    expect(control.messageId).toMatch(PI_SHORT_ID);
    // The full path blocked the loop here, now, on this fixture.
    expect(controlProbe.worst()).toBeGreaterThan(CONTROL_FLOOR_MS);
    // And the tail path is a different order of thing beside it.
    expect(coldProbe.worst() * TAIL_MARGIN).toBeLessThan(controlProbe.worst());
    expect(warmProbe.worst() * TAIL_MARGIN).toBeLessThan(controlProbe.worst());
  }, 120_000);

  it.skipIf(!HAS_KERNEL_IO_COUNTER)(
    "reads its two scan windows, not the transcript",
    async () => {
      // The same property with no clock in it, so it holds on any machine at any
      // load: the bounded writer reads the head and the tail and nothing between.
      const file = freshCopy("bytes.jsonl");
      await prepareTranscriptForSystemEntryAppend(file);
      const tailBefore = charsRead() ?? 0;
      const tail = notice(file, "tail notice");
      const tailBytes = (charsRead() ?? 0) - tailBefore;

      // CONTROL, on a copy of the same fixture: the full path, whose whole cost is
      // that it reads all of it. Without this the byte bound above could be met by
      // a counter that sees nothing -- the way a byte control that measured the
      // FIXTURE rather than the reader once did (lane fix-transcript-warm-test-timing).
      const controlFile = wholeFileControlCopy("bytes-control.jsonl");
      const controlBefore = charsRead() ?? 0;
      const control = notice(controlFile, "control notice");
      const controlBytes = (charsRead() ?? 0) - controlBefore;

      report(`[append-block] tail read=${tailBytes}B control read=${controlBytes}B fixture=${sourceBytes}B`);

      expect(tail.messageId).toMatch(UUID);
      expect(control.messageId).toMatch(PI_SHORT_ID);
      expect(tailBytes).toBeGreaterThan(0);
      expect(tailBytes).toBeLessThan(TAIL_READ_CEILING_BYTES);
      expect(controlBytes).toBeGreaterThanOrEqual(sourceBytes);
    },
    120_000,
  );

  it("keeps the parent chain, the file and a later full load intact", async () => {
    const file = freshCopy("chain.jsonl");
    const sourceContent = fs.readFileSync(source);
    await prepareTranscriptForSystemEntryAppend(file);

    const first = notice(file, "first notice");
    const second = notice(file, "second notice");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.messageId).toMatch(UUID);

    const raw = fs.readFileSync(file);
    // Nothing before the append was touched: the file grew, byte for byte.
    expect(raw.subarray(0, sourceContent.length).equals(sourceContent)).toBe(true);

    const lines = raw.toString("utf8").trimEnd().split("\n");
    const firstEntry = JSON.parse(lines[lines.length - 2]) as { id: string; parentId: string; type: string };
    const secondEntry = JSON.parse(lines[lines.length - 1]) as { id: string; parentId: string; type: string };
    expect(firstEntry.type).toBe("message");
    expect(firstEntry.id).toBe(first.messageId);
    expect(firstEntry.parentId).toBe(fixture.lastEntryId);
    expect(secondEntry.id).toBe(second.messageId);
    expect(secondEntry.parentId).toBe(first.messageId);

    // The reader every consumer actually uses agrees: the notices are the leaf
    // path's last two entries, and no earlier entry was lost.
    const manager = SessionManager.open(file);
    expect(manager.getEntries().length).toBe(fixture.entryCount + 2);
    expect(manager.getLeafId()).toBe(second.messageId);
    const branch = manager.getBranch().map((entry) => entry.id);
    expect(branch.length).toBe(fixture.entryCount + 2);
    expect(branch[branch.length - 2]).toBe(first.messageId);
    expect(branch[branch.length - 1]).toBe(second.messageId);

    const stored = manager.getEntry(second.messageId ?? "") as
      | { message?: { role?: string; playerOneSystem?: { type?: string }; provenance?: { kind?: string } } }
      | undefined;
    expect(stored?.message?.role).toBe("user");
    expect(stored?.message?.playerOneSystem?.type).toBe("resource-pressure");
    expect(stored?.message?.provenance?.kind).toBe("internal_system");

    // The live push keeps its sequence: 48001 entries in, then 48002.
    const pushed = updates.filter(
      (update) => update.messageId === first.messageId || update.messageId === second.messageId,
    );
    expect(pushed.length).toBe(2);
    expect(pushed[0]?.messageSeq).toBe(fixture.entryCount + 1);
    expect(pushed[1]?.messageSeq).toBe(fixture.entryCount + 2);
  }, 120_000);

  it("falls back to SessionManager when the transcript is not tail-appendable", async () => {
    // A v1 session: pi migrates it and rewrites the whole file, so a bounded
    // append would be wrong. Nothing that works today may stop working.
    const legacy = path.join(root, "legacy-source.jsonl");
    const legacyFixture = writeTranscript(legacy, 2 * MB, { version: 1 });
    const file = freshCopy("legacy.jsonl", legacy);
    await prepareTranscriptForSystemEntryAppend(file);

    const result = notice(file, "legacy notice");
    expect(result.ok).toBe(true);
    expect(result.messageId).toMatch(PI_SHORT_ID);

    const manager = SessionManager.open(file);
    expect(manager.getLeafId()).toBe(result.messageId);
    expect(manager.getEntries().length).toBe(legacyFixture.entryCount + 1);
    expect(manager.getHeader()?.version).toBe(3);
  }, 120_000);

  it("appends by tail with a COLD sequence seed, and does not stop the loop to earn one", async () => {
    /**
     * The 0.3.196 residue, at unit scale.
     *
     * A cold seed used to end the bounded writer, so the caller opened the whole
     * file to learn a sequence the append does not need. That is not a cold-start
     * cost: on a busy session any other writer's append between the seed and the
     * plan drops the seed, so the move's notice met it every time. Measured in
     * the burst e2e it was one 1103 ms block per window, attributed by the loop
     * monitor to `system-entry:whole-file:sequence_seed_unavailable`.
     *
     * The arm below never seeds. The RED CONTROL beside it is the same fixture
     * that the writer must still refuse, which is the block this case is about,
     * happening on this box while the case runs.
     */
    const file = freshCopy("cold-seed.jsonl");
    const coldProbe = startLoopLagProbe();
    await idle(60);
    const first = notice(file, "unseeded notice");
    const second = notice(file, "second unseeded notice");
    await idle(60);
    coldProbe.stop();

    const controlFile = wholeFileControlCopy("cold-seed-control.jsonl");
    const controlProbe = startLoopLagProbe();
    await idle(60);
    const control = notice(controlFile, "control notice");
    await idle(60);
    controlProbe.stop();

    report(
      `[append-block] cold-seed worst=${coldProbe.worst()}ms ticks=${coldProbe.ticks()} control worst=${controlProbe.worst()}ms ticks=${controlProbe.ticks()}`,
    );

    // Both unseeded appends took the tail path: pi's short ids come from the
    // SessionManager path, the full UUID is the tail writer's own (0.3.194's
    // contract, kept -- pi has no in-memory index here to reject an 8-hex id
    // against, so it takes pi's own randomUUID fallback).
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.messageId).toMatch(UUID);
    expect(second.messageId).toMatch(UUID);
    expect(control.messageId).toMatch(PI_SHORT_ID);

    // Uncertified, so no sequence is published for either: the accelerator is
    // the thing that was lost, and saying nothing is the honest report.
    const pushed = updates.filter(
      (update) => update.messageId === first.messageId || update.messageId === second.messageId,
    );
    expect(pushed.length).toBe(2);
    expect(pushed[0]?.messageSeq).toBeUndefined();
    expect(pushed[1]?.messageSeq).toBeUndefined();

    // The file is right: both entries on the leaf, chained, nothing rewritten.
    const manager = SessionManager.open(file);
    expect(manager.getEntries().length).toBe(fixture.entryCount + 2);
    expect(manager.getLeafId()).toBe(second.messageId);
    expect(manager.getEntry(first.messageId ?? "")?.parentId).toBe(fixture.lastEntryId);
    expect(manager.getEntry(second.messageId ?? "")?.parentId).toBe(first.messageId);

    // The red control blocked the loop here, now, on this fixture...
    expect(controlProbe.worst()).toBeGreaterThan(CONTROL_FLOOR_MS);
    // ...and TWO unseeded appends together are a different order of thing.
    expect(coldProbe.worst() * TAIL_MARGIN).toBeLessThan(controlProbe.worst());
  }, 120_000);
});
