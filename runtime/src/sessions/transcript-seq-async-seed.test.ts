import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getSessionTranscriptSeqForEntry,
  installSessionTranscriptSeqTracker,
  resetSessionTranscriptSeqSeedCacheForTest,
  seedSessionTranscriptSeqAsync,
} from "./transcript-seq.js";
import { appendTranscriptEntryByTail } from "./transcript-tail-append.js";

/**
 * The second of the two whole-file passes the 0.3.194 block was made of.
 *
 * `readStableTranscriptSeed` reads the transcript with `readFileSync` and
 * `JSON.parse`s every line, in one macrotask. This seeder does the same counting
 * in bounded chunks with an `await` between them. The property is not "it
 * counts" -- the synchronous one counts too -- but "it counts the SAME while the
 * loop keeps running", so both arms are here.
 */

const MB = 1024 * 1024;

function startLoopLagProbe(checkMs = 10): { worst: () => number; stop: () => void } {
  let worst = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - checkMs;
    last = now;
    if (lag > worst) {
      worst = lag;
    }
  }, checkMs);
  return { worst: () => worst, stop: () => clearInterval(handle) };
}

function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function systemMessage(text: string) {
  return { role: "user" as const, content: text, timestamp: 1_700_000_000_000 };
}

describe("seedSessionTranscriptSeqAsync", () => {
  let root: string;
  let caseIndex = 0;

  beforeEach(() => {
    const base = fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
    root = fs.mkdtempSync(path.join(base, "seq-async-seed-"));
    resetSessionTranscriptSeqSeedCacheForTest();
  });

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  /**
   * A transcript whose lines are deliberately NOT all sequence-consuming: a
   * label and a plain custom entry occupy no slot, so a seeder that counted
   * lines instead of classifying them would come out too high.
   */
  function writeMixedTranscript(name: string, targetBytes: number): { file: string; seqEntries: number } {
    caseIndex += 1;
    const file = path.join(root, `${name}-${caseIndex}.jsonl`);
    const handle = fs.openSync(file, "w");
    let written = 0;
    let seqEntries = 0;
    let index = 0;
    let parentId: string | null = null;
    try {
      const header = `${JSON.stringify({
        type: "session",
        version: 3,
        id: "00000000-0000-4000-8000-000000000000",
        timestamp: new Date(0).toISOString(),
        cwd: root,
      })}\n`;
      fs.writeSync(handle, header);
      written += Buffer.byteLength(header);
      let block = "";
      while (written < targetBytes) {
        index += 1;
        const id = index.toString(16).padStart(8, "0");
        const base = { id, parentId, timestamp: new Date(index * 1000).toISOString() };
        let line: string;
        if (index % 11 === 0) {
          line = `${JSON.stringify({ ...base, type: "label", targetId: parentId ?? id, label: "marker" })}\n`;
        } else if (index % 17 === 0) {
          line = `${JSON.stringify({ ...base, type: "custom", customType: "player-one.bookkeeping", data: {} })}\n`;
        } else {
          seqEntries += 1;
          line = `${JSON.stringify({
            ...base,
            type: "message",
            message: {
              role: index % 2 === 0 ? "assistant" : "user",
              content: [{ type: "text", text: "x".repeat(880) }],
            },
          })}\n`;
        }
        parentId = id;
        block += line;
        written += Buffer.byteLength(line);
        if (block.length > 2 * MB) {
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
    return { file, seqEntries };
  }

  it("counts what the synchronous seed counts, without blocking the loop", async () => {
    const { file, seqEntries } = writeMixedTranscript("mixed", 24 * MB);
    const control = path.join(root, "control.jsonl");
    fs.copyFileSync(file, control);

    // Arm A: the synchronous seed, through the tracker that owns it today.
    const syncProbe = startLoopLagProbe();
    await idle(50);
    const manager = SessionManager.open(control);
    installSessionTranscriptSeqTracker(manager);
    const controlId = manager.appendMessage(systemMessage("control"));
    const controlSeq = getSessionTranscriptSeqForEntry(manager, controlId);
    await idle(50);
    syncProbe.stop();

    // Arm B: the asynchronous seed, then a bounded append that uses it.
    const asyncProbe = startLoopLagProbe();
    await idle(50);
    expect(await seedSessionTranscriptSeqAsync(file)).toBe(true);
    const appended = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("async") });
    await idle(50);
    asyncProbe.stop();

    // eslint-disable-next-line no-console
    console.log(
      `[async-seed] sync worst=${syncProbe.worst()}ms async worst=${asyncProbe.worst()}ms entries=${seqEntries}`,
    );

    expect(controlSeq).toBe(seqEntries + 1);
    expect(appended?.messageSeq).toBe(seqEntries + 1);
    // The control proves the file is big enough for the measurement to mean
    // something: the same counting on the loop is plainly visible.
    expect(syncProbe.worst()).toBeGreaterThan(30);
    // The asynchronous seed must stay a small fraction of the synchronous one.
    // A fixed 30 ms bound read scheduler noise as a block on the 2-CPU battery
    // runner: sync 578 ms, async 35 ms (run 38848258070, runtime-unit 2/4). The
    // bound now scales with the control: at least 30 ms, at most 100 ms (half
    // production's 200 ms alarm), and never above a fifth of the synchronous
    // gap, so a seed that went synchronous still fails.
    const asyncCeiling = Math.max(30, Math.min(100, syncProbe.worst() / 5));
    expect(asyncProbe.worst()).toBeLessThan(asyncCeiling);
  }, 120_000);

  it("does not read the file again once the seed is current", async () => {
    const { file } = writeMixedTranscript("cached", 2 * MB);
    expect(await seedSessionTranscriptSeqAsync(file)).toBe(true);
    // If it opened the file it would fail; it answers from the cached seed,
    // which readCachedTranscriptSeed re-stats -- so a DELETED file must fail.
    fs.rmSync(file);
    expect(await seedSessionTranscriptSeqAsync(file)).toBe(false);
  });

  it("caches nothing when the transcript changes under the scan", async () => {
    const { file } = writeMixedTranscript("moving", 8 * MB);
    const line = `${JSON.stringify({
      type: "message",
      id: "ffffffff",
      parentId: null,
      timestamp: new Date(1000).toISOString(),
      message: { role: "user", content: "interloper" },
    })}\n`;
    // Write on EVERY loop turn until the scan settles, rather than once from a
    // timer: a single `setTimeout(0)` can land before the scan's first read, in
    // which case the interloper is part of the baseline and nothing is detected
    // (it did, once, under a loaded batch). A 8 MB file is 16 chunks, so the
    // scan yields many times and several of these land inside it.
    let running = true;
    let appends = 0;
    const writeOnEveryTurn = () => {
      if (!running) {
        return;
      }
      fs.appendFileSync(file, line);
      appends += 1;
      setImmediate(writeOnEveryTurn);
    };
    setImmediate(writeOnEveryTurn);
    const seeded = await seedSessionTranscriptSeqAsync(file);
    running = false;
    expect(appends).toBeGreaterThan(1);
    expect(seeded).toBe(false);
    // Nothing usable was cached -- and the writer still writes, unseeded and
    // with no sequence to report. This is the whole shape of the 0.3.196
    // residue: on a busy session the seed is lost as fast as it can be taken,
    // and making the WRITE conditional on it put a 96 MB parse on the loop for
    // every project-move notice.
    const unseeded = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("unseeded") });
    expect(unseeded?.seeded).toBe(false);
    expect(unseeded?.messageSeq).toBeUndefined();

    // Control: with the file at rest the same call seeds, certifies and counts.
    expect(await seedSessionTranscriptSeqAsync(file)).toBe(true);
    const seededAppend = appendTranscriptEntryByTail({ transcriptPath: file, message: systemMessage("yes") });
    expect(seededAppend?.seeded).toBe(true);
    expect(seededAppend?.messageSeq).toBeGreaterThan(0);
  }, 60_000);

  it("answers false for a path it cannot read", async () => {
    expect(await seedSessionTranscriptSeqAsync(path.join(root, "absent.jsonl"))).toBe(false);
    expect(await seedSessionTranscriptSeqAsync(root)).toBe(false);
  });
});
