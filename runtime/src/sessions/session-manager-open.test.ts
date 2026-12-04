import * as fs from "node:fs";
import fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { takeBusiestLoopHolderSinceLastRead } from "../infra/loop-holders.js";
import { openSessionManagerOffLoop } from "./session-manager-open.js";
import {
  getSessionTranscriptSeqForEntry,
  getSessionTranscriptSeqSeedCacheStatsForTest,
  installSessionTranscriptSeqTracker,
  resetSessionTranscriptSeqSeedCacheForTest,
} from "./transcript-seq.js";

/**
 * The 0.3.197 block, at the tenant's shape.
 *
 * `[event-loop] blocked for 12848ms ... session:agent:main:main (1 task(s),
 * 12948ms)`, `queueAhead=0`: ONE task on the operator's main session lane, whose
 * transcript is of the order of 100 MB. A turn's first act on a session is
 * `SessionManager.open`, which reads and `JSON.parse`s the whole transcript in
 * its constructor, synchronously, and a turn is a queued lane task -- so the
 * 0.3.196 drain budget, which bounds what a lane's QUEUE sums to, cannot touch
 * it.
 *
 * Two things are proved here and they are not the same thing.
 *
 * PARITY, exactly. A loader that is fast and subtly different is worse than the
 * slow one: this is the array a turn reads its history from and writes its next
 * entry onto. Entry for entry against `SessionManager.open` on the same file.
 *
 * COST, against a control on the same box. The measure is production's
 * (`infra/event-loop-monitor.ts`): a `setInterval` cannot fire while the loop is
 * blocked, so the gap between its ticks beyond the interval IS the block. The
 * bound is a RATIO and not a number of milliseconds, for the reason the sibling
 * `gateway/system-entry-append-block.test.ts` records: an absolute bound on this
 * box states how quiet the machine is rather than what the code does, and it
 * failed about one run in three. The control is `SessionManager.open` over a
 * copy of the same fixture, taken moments apart, and it has to clear a floor of
 * its own or a box on which nothing blocks would pass by doing nothing.
 */

const MB = 1024 * 1024;
/** The tenant's main transcript is of the order of 100 MB; 48 MB is the 194/196 fixture size. */
const TRANSCRIPT_BYTES = 48 * MB;
/** The synchronous open must really block, or the ratio below means nothing. */
const CONTROL_FLOOR_MS = 50;
/** How many times better than the synchronous open the off-loop one must be. */
const OFF_LOOP_MARGIN = 4;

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
 * The margins on every run rather than only on a red one: vitest buffers a
 * file's console output and prints it only when the file fails, and the numbers
 * behind a ratio are the whole record of how close a run came. fd 1 is not
 * buffered.
 */
function report(line: string): void {
  fs.writeSync(1, `${line}\n`);
}

function hexId(index: number): string {
  return index.toString(16).padStart(8, "0");
}

/**
 * A real pi session file: a v3 header, then a chained parentId tree with both
 * roles present, so `SessionManager.open` treats it exactly as it treats the
 * tenant's -- flushed, assistant-bearing, no migration.
 */
function writeTranscript(file: string, targetBytes: number): { entryCount: number; lastEntryId: string } {
  const handle = fs.openSync(file, "w");
  let written = 0;
  let entryCount = 0;
  let lastEntryId = "";
  try {
    const header = `${JSON.stringify({
      type: "session",
      version: 3,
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
          // A multi-byte character in every entry, so a chunk boundary that
          // splits one would corrupt the parse. The synchronous loader carries
          // a StringDecoder across its reads for exactly this reason and so
          // must the asynchronous one; without this the fixture is pure ASCII
          // and the decoder is untested.
          content: [{ type: "text", text: `${"x".repeat(870)} café 你好` }],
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

describe("openSessionManagerOffLoop", () => {
  let fixtureRoot: string;
  let source: string;
  let sourceBytes: number;
  let fixture: { entryCount: number; lastEntryId: string };
  let root: string;

  beforeAll(() => {
    // tmpfs when the box has it: 48 MB off a disk dominates the measurement the
    // fixture is here to make. No case mutates the source.
    const base = fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
    fixtureRoot = fs.mkdtempSync(path.join(base, "session-open-source-"));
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
    const base = fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
    root = fs.mkdtempSync(path.join(base, "session-open-"));
    takeBusiestLoopHolderSinceLastRead();
  });

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  /** A path this process has never opened before. */
  function freshCopy(name: string, from = source): string {
    const target = path.join(root, name);
    fs.copyFileSync(from, target);
    return target;
  }

  it("returns exactly what SessionManager.open returns", async () => {
    const file = freshCopy("parity.jsonl");
    const control = SessionManager.open(file);
    const opened = await openSessionManagerOffLoop(file, "test:session-load");

    expect(opened.path).toBe("preloaded");
    expect(opened.manager.getEntries()).toEqual(control.getEntries());
    expect(opened.manager.getSessionId()).toBe(control.getSessionId());
    // The leaf is the parent of the next append: a loader that got it wrong
    // would fork the transcript rather than extend it.
    expect(opened.manager.getLeafId()).toBe(control.getLeafId());
    expect(opened.manager.getCwd()).toBe(control.getCwd());
    expect(opened.manager.getSessionFile()).toBe(control.getSessionFile());
    expect(opened.manager.getSessionDir()).toBe(control.getSessionDir());
    expect(opened.manager.buildSessionContext()).toEqual(control.buildSessionContext());
    const lastEntry = opened.manager.getEntries().at(-1) as { id?: string } | undefined;
    expect(lastEntry?.id).toBe(fixture.lastEntryId);
    // `getEntries` is the conversation, so the session header is not among them.
    expect(opened.manager.getEntries().length).toBe(fixture.entryCount);
  });

  it("does not hold the loop for the length of the transcript, and the control does", async () => {
    const armFile = freshCopy("arm.jsonl");
    const controlFile = freshCopy("control.jsonl");

    const armProbe = startLoopLagProbe();
    await idle(60);
    const arm = await openSessionManagerOffLoop(armFile, "test:session-load");
    await idle(60);
    armProbe.stop();

    // The CONTROL: the same file, the same size, the same box moments later,
    // opened the way every caller opened it before this loader existed.
    const controlProbe = startLoopLagProbe();
    await idle(60);
    const control = SessionManager.open(controlFile);
    await idle(60);
    controlProbe.stop();

    report(
      `[session-open] fixture=${sourceBytes}B entries=${fixture.entryCount} ` +
        `off-loop worst=${armProbe.worst()}ms ticks=${armProbe.ticks()} ctorMs=${arm.loopMs} ` +
        `control worst=${controlProbe.worst()}ms ticks=${controlProbe.ticks()}`,
    );

    expect(arm.path).toBe("preloaded");
    expect(arm.manager.getEntries().length).toBe(control.getEntries().length);
    expect(controlProbe.worst(), `the synchronous open must actually block (${sourceBytes}B)`).toBeGreaterThan(
      CONTROL_FLOOR_MS,
    );
    expect(
      armProbe.worst() * OFF_LOOP_MARGIN,
      `off-loop ${armProbe.worst()}ms against a control of ${controlProbe.worst()}ms`,
    ).toBeLessThan(controlProbe.worst());
  });

  it("charges its own time to a named loop holder, so a block can name the call", async () => {
    const file = freshCopy("named.jsonl");
    await openSessionManagerOffLoop(file, "turn:session-load");
    const busiest = takeBusiestLoopHolderSinceLastRead();

    // The 0.3.197 line named a lane and no call. This is the call.
    expect(busiest?.name).toBe("turn:session-load:preloaded");
    expect(busiest?.holds).toBe(1);
  });

  it("falls back to the synchronous open, named, for a file that is not a pi session", async () => {
    const file = path.join(root, "not-a-session.jsonl");
    fs.writeFileSync(file, `${JSON.stringify({ type: "message", id: "a" })}\n`);

    // `SessionManager.open` throws for this file, and that refusal is the
    // contract: a loader that quietly started a new session over it would lose
    // the file. The fallback must reproduce the throw, not paper over it.
    await expect(openSessionManagerOffLoop(file, "turn:session-load")).rejects.toThrow(/not a valid pi session/);
    expect(takeBusiestLoopHolderSinceLastRead()).toBeNull();
  });

  it("falls back to the synchronous open, named, when there is no file yet", async () => {
    const file = path.join(root, "fresh.jsonl");
    const opened = await openSessionManagerOffLoop(file, "turn:session-load");

    // A first turn on a new session: pi starts one in memory and keeps the
    // explicit path, which is what every caller relied on before this loader.
    expect(opened.path).toBe("whole-file:no_transcript_file");
    expect(opened.manager.getEntries()).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("falls back rather than answer from a file that changed under the read", async () => {
    const file = freshCopy("moving.jsonl");
    // A writer appending mid-read is a bug in its own right (callers hold the
    // session write lock), but a loader that answered from a half-read file
    // would turn it into a lost entry. It defers instead.
    //
    // The append lands on the loader's SECOND chunk read, not on a timer. A
    // `setTimeout(15)` raced the loader's own `open` and first `stat`: on a
    // starved box (4.0.35's runtime-unit 1/4, the parity case beside it took
    // 4.6 s) the timers phase ran the append before the loader had taken its
    // `before` stat, so the file was already whole when the read began, nothing
    // changed under it, and the loader rightly answered `preloaded`. The
    // fixture is 48 MB and a chunk is 1 MB, so the second read is always inside
    // the span between the loader's two `stat`s, however slow the box is.
    const realOpen = fsPromises.open.bind(fsPromises);
    const open = vi.spyOn(fsPromises, "open").mockImplementation((async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (String(args[0]) !== file) {
        return handle;
      }
      const realRead = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<unknown>;
      let reads = 0;
      handle.read = (async (...readArgs: unknown[]) => {
        reads += 1;
        if (reads === 2) {
          fs.appendFileSync(
            file,
            `${JSON.stringify({ type: "message", id: "deadbeef", parentId: fixture.lastEntryId, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "late" }] } })}\n`,
          );
        }
        return realRead(...readArgs);
      }) as typeof handle.read;
      return handle;
    }) as typeof fsPromises.open);
    let opened: Awaited<ReturnType<typeof openSessionManagerOffLoop>>;
    try {
      opened = await openSessionManagerOffLoop(file, "turn:session-load");
    } finally {
      open.mockRestore();
    }

    expect(opened.path).toBe("whole-file:file_changed_under_read");
    // ...and what it returned is the file as it now stands, entry for entry.
    expect(opened.manager.getEntries()).toEqual(SessionManager.open(file).getEntries());
    expect(opened.manager.getEntries().length).toBe(fixture.entryCount + 1);
  });

  it("refuses the preloaded route if pi's constructor is not the shape it expects", async () => {
    // The entries go in through a constructor pi declares private, so the shape
    // is asserted before the cast is used. `runtime/package.json` pins pi to an
    // exact version and the parity case above would go red on a change, but a
    // fallback costs one property read and removes the class of failure where a
    // sixth argument means something else now.
    const file = freshCopy("shape.jsonl");
    const original = Object.getOwnPropertyDescriptor(SessionManager, "length");
    Object.defineProperty(SessionManager, "length", { value: 4, configurable: true });
    try {
      const opened = await openSessionManagerOffLoop(file, "turn:session-load");
      expect(opened.path).toBe("whole-file:pi_constructor_shape");
      expect(opened.manager.getEntries().length).toBe(fixture.entryCount);
    } finally {
      if (original) {
        Object.defineProperty(SessionManager, "length", original);
      }
    }
  });

  it("seeds the transcript-seq cache off-loop during open so subsequent appends avoid sync full-file reads", async () => {
    resetSessionTranscriptSeqSeedCacheForTest();
    const file = path.join(root, "seed-from-open.jsonl");
    const header = {
      type: "session",
      version: 3,
      id: "00000000-0000-4000-8000-000000000002",
      timestamp: new Date(0).toISOString(),
      cwd: root,
    };
    const rows = [
      {
        type: "message",
        id: "00000001",
        parentId: null,
        timestamp: new Date(1000).toISOString(),
        message: { role: "user", content: "first" },
      },
      {
        type: "label",
        id: "00000002",
        parentId: "00000001",
        timestamp: new Date(2000).toISOString(),
        targetId: "00000001",
        label: "pin",
      },
      {
        type: "message",
        id: "00000003",
        parentId: "00000002",
        timestamp: new Date(3000).toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: "second" }] },
      },
    ];
    fs.writeFileSync(file, `${[header, ...rows].map((row) => JSON.stringify(row)).join("\n")}\n`, "utf-8");

    const opened = await openSessionManagerOffLoop(file, "turn:session-load");
    expect(opened.path).toBe("preloaded");
    installSessionTranscriptSeqTracker(opened.manager);
    const id = opened.manager.appendMessage({ role: "user", content: "third", timestamp: 4000 });
    expect(getSessionTranscriptSeqForEntry(opened.manager, id)).toBe(3);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(0);
  });
});
