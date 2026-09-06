import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { warmTranscriptForSynchronousRead } from "./transcript-warm.js";

// The half of a system-entry write that does not have to be on the event loop.
//
// `appendSystemEntry` -> `SessionManager.open` reads and parses the WHOLE
// transcript synchronously. The parse has to be synchronous; the read does not.
// On the 0.3.194 tenant the same append cost 9016 ms cold and 1696 ms warm on
// the same file 1.7 seconds later, so the read was five sixths of it.

const MB = 1024 * 1024;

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

describe("warmTranscriptForSynchronousRead", () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-warm-"));
    file = path.join(root, "transcript.jsonl");
    const line = `${JSON.stringify({ id: "x", type: "message", message: { role: "user", content: "y".repeat(900) } })}\n`;
    const chunk = line.repeat(1000);
    const handle = fs.openSync(file, "w");
    try {
      // ~24 MB, enough that a synchronous read of it is plainly visible on the loop.
      for (let written = 0; written < 24 * MB; written += chunk.length) {
        fs.writeSync(handle, chunk);
      }
    } finally {
      fs.closeSync(handle);
    }
  });

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  // Both arms move the SAME bytes -- eight passes over the same file -- so the
  // only difference between them is which thread does the waiting. One pass is
  // not enough to measure on a tmpfs box, where the kernel hands back 24 MB in
  // about ten milliseconds; on the tenant's volume one cold pass was seconds.
  const PASSES = 8;

  it("reads the whole file without blocking the event loop", async () => {
    const probe = startLoopLagProbe();
    const startedAt = Date.now();
    for (let i = 0; i < PASSES; i++) {
      await warmTranscriptForSynchronousRead(file);
    }
    const asyncMs = Date.now() - startedAt;
    probe.stop();
    const asyncWorst = probe.worst();

    // CONTROL. Without this the assertion above proves nothing: a warm pass
    // that read no bytes at all would also keep the loop alive. Same file, same
    // number of passes, through the synchronous call pi's loader makes -- the
    // shape `SessionManager.open` uses.
    const syncProbe = startLoopLagProbe();
    let bytes = 0;
    for (let i = 0; i < PASSES; i++) {
      bytes += fs.readFileSync(file).length;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    syncProbe.stop();
    const syncWorst = syncProbe.worst();

    expect(bytes).toBeGreaterThan(PASSES * 20 * MB);
    // The synchronous arm stops the loop for its whole read.
    expect(syncWorst).toBeGreaterThan(30);
    // The asynchronous arm does not, and it really did the work.
    expect(asyncWorst).toBeLessThan(syncWorst);
    expect(asyncMs).toBeGreaterThan(0);
    expect(probe.ticks()).toBeGreaterThan(3);
  }, 60_000);

  it("is silent about a file that is not there", async () => {
    await expect(warmTranscriptForSynchronousRead(path.join(root, "absent.jsonl"))).resolves.toBeUndefined();
  });

  it("is silent about a directory handed to it by mistake", async () => {
    await expect(warmTranscriptForSynchronousRead(root)).resolves.toBeUndefined();
  });
});
