import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { warmTranscriptForSynchronousRead } from "./transcript-warm.js";

// The half of a system-entry write that does not have to be on the event loop.
//
// `appendSystemEntry` -> `SessionManager.open` reads and parses the WHOLE
// transcript synchronously. The parse has to be synchronous; the read does not.
// On the 0.3.194 tenant the same append cost 9016 ms cold and 1696 ms warm on
// the same file 1.7 seconds later, so the read was five sixths of it.
//
// The property is "the warm does not hold the loop", and it is measured the way
// production measures it: the longest gap between the ticks of a `setInterval`.
// It is deliberately NOT measured as a tick COUNT, which is what an earlier
// version of this file asserted and what took the v0.3.195 tag battery red
// (`expected 2 to be greater than 3`, GitHub run 34025955982): counting ticks
// asks the runner's disk to be slow enough for the work to be observable, and a
// hosted runner finished eight passes over the fixture inside two ticks. Both
// arms below run for a fixed WALL-CLOCK window instead, so a fast box does more
// passes rather than fewer ticks and the assertions do not move.

const MB = 1024 * 1024;

/**
 * The longest a single macrotask may hold the loop while a transcript is warmed.
 * The bound `system-entry-append-block.test.ts` holds the same path to, and it
 * passed the same battery. Measured here under eight CPU hogs, twenty runs: the
 * asynchronous arm's worst gap was 2-17 ms, and 22 ms was the worst a standalone
 * probe saw under sixteen. Scheduler noise on a loaded runner does not reach it.
 *
 * It was four times stricter than production's own alarm
 * (`EVENT_LOOP_BLOCKED_THRESHOLD_MS`, 200 ms), with room to relax it towards
 * that number if a runner ever grazed it. One did: the 2-CPU self-hosted
 * battery runner, shared with three other lanes, saw 55 ms (v4.0.2 tag battery,
 * run 38821956769). At 100 ms it is still half the alarm, and the synchronous
 * control, which holds the loop for its whole 250 ms window, must still exceed
 * it. What must not be relaxed is the shape: a bound on the worst gap, over a
 * window set by the clock.
 */
const MAX_LOOP_BLOCK_MS = 100;

/**
 * How long each arm reads for. Five times the bound, so the synchronous control
 * -- one macrotask for the whole window -- clears it by a wide margin on any
 * machine, however fast its storage: the window is set by the clock, not by how
 * many bytes the box can move.
 */
const READ_WINDOW_MS = 250;

/**
 * The measure that matters. A `setInterval` cannot fire while the loop is
 * blocked, so the gap between its ticks beyond the interval IS the block -- the
 * same instrument `infra/event-loop-monitor.ts` reports in production as
 * `[event-loop] blocked for Nms`.
 */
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

/** The one call shape `warmTranscriptForSynchronousRead` makes on the handle. */
type HandleRead = (
  buffer: Buffer,
  offset: number,
  length: number,
  position: number | null,
) => Promise<{ bytesRead: number }>;

const REAL_PROMISES_OPEN = fs.promises.open;

function setPromisesOpen(fn: unknown): void {
  (fs.promises as unknown as { open: unknown }).open = fn;
}

/**
 * Count what the warm actually reads, without timing anything.
 *
 * Wall-clock evidence cannot tell a warm that read the file from one that
 * returned early, so the byte count is taken from the handle itself: a machine
 * with no clock in it answers this one.
 */
function instrumentReads(): { bytes: () => number; reads: () => number; restore: () => void } {
  let bytes = 0;
  let reads = 0;
  const realOpen = REAL_PROMISES_OPEN;
  setPromisesOpen(async (file: string, flags: string) => {
    const handle = await realOpen(file, flags);
    const realRead = handle.read.bind(handle) as unknown as HandleRead;
    (handle as unknown as { read: HandleRead }).read = async (buffer, offset, length, position) => {
      const result = await realRead(buffer, offset, length, position);
      reads += 1;
      bytes += result.bytesRead;
      return result;
    };
    return handle;
  });
  return {
    bytes: () => bytes,
    reads: () => reads,
    restore: () => setPromisesOpen(realOpen),
  };
}

describe("warmTranscriptForSynchronousRead", () => {
  let root: string;
  let file: string;
  let fileBytes: number;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-warm-"));
    file = path.join(root, "transcript.jsonl");
    const line = `${JSON.stringify({ id: "x", type: "message", message: { role: "user", content: "y".repeat(900) } })}\n`;
    const chunk = line.repeat(1000);
    const handle = fs.openSync(file, "w");
    try {
      // ~24 MB: a transcript of the shape the notice path meets, and enough
      // chunks that the warm has to yield to the loop many times over.
      for (let written = 0; written < 24 * MB; written += chunk.length) {
        fs.writeSync(handle, chunk);
      }
    } finally {
      fs.closeSync(handle);
    }
    fileBytes = fs.statSync(file).size;
  });

  afterAll(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  afterEach(() => {
    // A patched `fs.promises.open` outliving its case would be someone else's
    // afternoon; the instrument restores itself, and this is the belt.
    setPromisesOpen(REAL_PROMISES_OPEN);
  });

  it("reads every byte of the file, in chunks", async () => {
    const instrument = instrumentReads();
    try {
      await warmTranscriptForSynchronousRead(file);
    } finally {
      instrument.restore();
    }

    // Not "it read something": the whole file, exactly once.
    expect(instrument.bytes()).toBe(fileBytes);
    // And in bounded pieces rather than one gulp -- a single whole-file read
    // would hold the loop for as long as the file takes, which is the shape
    // this module exists to replace.
    expect(instrument.reads()).toBeGreaterThan(Math.floor(fileBytes / MB));
  });

  it("keeps the event loop responsive for as long as it reads", async () => {
    // Both arms move the same bytes off the same file for the same length of
    // time. The only difference between them is which thread does the waiting.
    const probe = startLoopLagProbe();
    const startedAt = Date.now();
    let passes = 0;
    while (Date.now() - startedAt < READ_WINDOW_MS) {
      await warmTranscriptForSynchronousRead(file);
      passes += 1;
    }
    await idle(30);
    probe.stop();

    // CONTROL. Without it the assertion below proves nothing: a probe that
    // cannot see a block would report a small worst gap for anything at all.
    // This is the synchronous call pi's loader makes -- the shape
    // `SessionManager.open` uses -- on the same file, for the same window, and
    // because nothing awaits inside the window it is one macrotask.
    const syncProbe = startLoopLagProbe();
    await idle(30);
    const syncStartedAt = Date.now();
    let syncPasses = 0;
    let syncBytes = 0;
    while (Date.now() - syncStartedAt < READ_WINDOW_MS) {
      syncBytes += fs.readFileSync(file).length;
      syncPasses += 1;
    }
    await idle(30);
    syncProbe.stop();

    // eslint-disable-next-line no-console
    console.log(
      `[transcript-warm] async worst=${probe.worst()}ms ticks=${probe.ticks()} passes=${passes} | sync worst=${syncProbe.worst()}ms ticks=${syncProbe.ticks()} passes=${syncPasses}`,
    );

    // Both arms really ran, on a file with bytes in it.
    expect(passes).toBeGreaterThan(0);
    expect(syncPasses).toBeGreaterThan(0);
    expect(syncBytes).toBeGreaterThanOrEqual(fileBytes);
    // The synchronous arm stops the loop for its whole window.
    expect(syncProbe.worst()).toBeGreaterThan(MAX_LOOP_BLOCK_MS);
    // The asynchronous arm never holds it for longer than one notice may.
    expect(probe.worst()).toBeLessThan(MAX_LOOP_BLOCK_MS);
  }, 60_000);

  it("is silent about a file that is not there", async () => {
    await expect(warmTranscriptForSynchronousRead(path.join(root, "absent.jsonl"))).resolves.toBeUndefined();
  });

  it("is silent about a directory handed to it by mistake", async () => {
    await expect(warmTranscriptForSynchronousRead(root)).resolves.toBeUndefined();
  });
});
