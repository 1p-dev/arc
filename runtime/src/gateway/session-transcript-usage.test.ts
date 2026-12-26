import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { invalidateSessionTranscriptMutation } from "../sessions/transcript-mutations.js";
import {
  clearTranscriptUsageForTests,
  readTranscriptUsage,
  transcriptUsageScansSettledForTests,
  USAGE_SYNC_READ_BYTES,
} from "./session-transcript-usage.js";

/**
 * The running total behind a session row's cost: it adds what was appended, and
 * starts again whenever the file is no longer the one it was counting.
 */

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-usage-"));
  file = path.join(dir, "chat.jsonl");
  clearTranscriptUsageForTests();
});

afterEach(async () => {
  clearTranscriptUsageForTests();
  await transcriptUsageScansSettledForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

function turn(input: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    message: {
      role: "assistant",
      provider: "openai",
      model: "gpt-5.4",
      content: "héllo 🙂",
      usage: { input, output: 1, cost: { total: input / 1_000 } },
      ...extra,
    },
  });
}

function toolResult(bytes: number): string {
  return JSON.stringify({ message: { role: "toolResult", content: "é".repeat(Math.ceil(bytes / 2)) } });
}

/** Longer than one bounded read, so its sums need the off-loop pass. */
function longTranscript(turns: number[]): string {
  return `${[toolResult(USAGE_SYNC_READ_BYTES), ...turns.map((input) => turn(input)), toolResult(USAGE_SYNC_READ_BYTES)].join("\n")}\n`;
}

/** The answer once every sum asked for is done. */
async function settled() {
  readTranscriptUsage(file, { scan: true });
  await transcriptUsageScansSettledForTests();
  return readTranscriptUsage(file);
}

describe("the running total", () => {
  test("adds only what was appended, and agrees with counting the file afresh", () => {
    let sum = 0;
    for (let n = 1; n <= 40; n++) {
      sum += n;
      fs.appendFileSync(file, `${turn(n)}\n${n % 7 === 0 ? `${toolResult(9_000)}\n` : ""}`);
      const running = readTranscriptUsage(file);
      expect(running?.inputTokens).toBe(sum);
      expect(running?.totalTokens).toBe(n);
      expect(running?.costUsd).toBeCloseTo(sum / 1_000, 8);
    }
    const running = readTranscriptUsage(file);
    clearTranscriptUsageForTests();
    expect(readTranscriptUsage(file)).toEqual(running);
  });

  test("a last line without its newline counts once, before and after it is finished", () => {
    fs.writeFileSync(file, `${turn(10)}\n${turn(5)}`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(15);
    fs.appendFileSync(file, `\n${turn(1)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(16);
  });

  test("a half-written last line counts when the rest arrives", () => {
    const line = turn(5);
    fs.writeFileSync(file, `${turn(10)}\n${line.slice(0, 40)}`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(10);
    fs.appendFileSync(file, `${line.slice(40)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(15);
  });

  test("restarts when the file is truncated", () => {
    fs.writeFileSync(file, `${turn(10)}\n${turn(5)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(15);
    fs.truncateSync(file, Buffer.byteLength(`${turn(10)}\n`));
    expect(readTranscriptUsage(file)?.inputTokens).toBe(10);
  });

  test("restarts when the file is truncated and has grown past where it was", () => {
    fs.writeFileSync(file, `${turn(10)}\n${turn(5)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(15);
    fs.truncateSync(file, Buffer.byteLength(`${turn(10)}\n`));
    fs.appendFileSync(file, `${toolResult(2_000)}\n${turn(7)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(17);
  });

  test("restarts when the file is rewritten in place, longer than it was", () => {
    fs.writeFileSync(file, `${turn(10)}\n${turn(5)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(15);
    fs.writeFileSync(file, `${toolResult(3_000)}\n${turn(100)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(100);
  });

  test("restarts when another file takes its name, even one that ends the same way", () => {
    const tail = `${toolResult(2_000)}\n`;
    fs.writeFileSync(file, `${turn(10)}\n${tail}`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(10);
    const next = path.join(dir, "next.jsonl");
    fs.writeFileSync(next, `${turn(90)}\n${tail}${turn(1)}\n`);
    fs.renameSync(next, file);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(91);
  });

  test("restarts when this process says it rewrote the file, whatever the bytes at its end", () => {
    const tail = `${toolResult(2_000)}\n`;
    fs.writeFileSync(file, `${turn(10)}\n${tail}`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(10);
    // Same length, same end, same inode: only the writer's notice tells.
    fs.writeFileSync(file, `${turn(90)}\n${tail}${turn(1)}\n`);
    invalidateSessionTranscriptMutation({ path: file, reason: "rewrite" });
    expect(readTranscriptUsage(file)?.inputTokens).toBe(91);
  });
});

describe("a compaction", () => {
  const compaction = () => JSON.stringify({ type: "compaction", summary: "earlier turns", tokensBefore: 90_000 });

  test("leaves no token total until the next turn reports the new size", () => {
    fs.writeFileSync(file, `${turn(90_000)}\n${compaction()}\n`);
    const compacted = readTranscriptUsage(file);
    expect(compacted?.totalTokens).toBeUndefined();
    expect(compacted?.totalTokensFresh).toBeUndefined();
    // Model and the sums are history, and stay.
    expect(compacted).toMatchObject({ model: "gpt-5.4", inputTokens: 90_000 });

    fs.appendFileSync(file, `${turn(12_000)}\n`);
    expect(readTranscriptUsage(file)).toMatchObject({ totalTokens: 12_000, totalTokensFresh: true });
  });

  test("is seen by a read of the end of a long file as well", () => {
    fs.writeFileSync(file, `${longTranscript([10])}${turn(90_000)}\n${compaction()}\n`);
    const tail = readTranscriptUsage(file);
    expect(tail?.totalTokens).toBeUndefined();
    expect(tail?.totalTokensFresh).toBeUndefined();
  });

  test("is not mistaken for a chat message that only mentions one", () => {
    const mention = JSON.stringify({ message: { role: "user", content: 'the word "compaction" in a sentence' } });
    fs.writeFileSync(file, `${turn(5_000)}\n${mention}\n`);
    expect(readTranscriptUsage(file)?.totalTokens).toBe(5_000);
  });
});

describe("a transcript longer than one bounded read", () => {
  test("is summed only for a caller that asks, and no part of a sum is shown", async () => {
    fs.writeFileSync(file, `${longTranscript([10, 20])}${turn(3)}\n`);
    const known = { modelProvider: "openai", model: "gpt-5.4", totalTokens: 3, totalTokensFresh: true };
    expect(readTranscriptUsage(file)).toEqual(known);
    await transcriptUsageScansSettledForTests();
    expect(readTranscriptUsage(file)).toEqual(known);

    expect(readTranscriptUsage(file, { scan: true })).toEqual(known);
    await transcriptUsageScansSettledForTests();
    expect(readTranscriptUsage(file)).toMatchObject({ ...known, inputTokens: 33, outputTokens: 3 });

    // From here an append is one bounded read again.
    fs.appendFileSync(file, `${turn(4)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(37);
  });

  test("a last line without its newline is not lost or counted twice by the off-loop sum", async () => {
    fs.writeFileSync(file, `${longTranscript([10])}${turn(5)}`);
    expect((await settled())?.inputTokens).toBe(15);
    fs.appendFileSync(file, `\n${turn(1)}\n`);
    expect(readTranscriptUsage(file)?.inputTokens).toBe(16);
  });

  test("counts what is appended while it is being summed", async () => {
    fs.writeFileSync(file, longTranscript([10]));
    readTranscriptUsage(file, { scan: true });
    const done = transcriptUsageScansSettledForTests();
    await new Promise((resolve) => setImmediate(resolve));
    fs.appendFileSync(file, `${turn(5)}\n`);
    await done;
    expect(readTranscriptUsage(file)?.inputTokens).toBe(15);
  });

  test("a rewrite during the sum discards it", async () => {
    fs.writeFileSync(file, longTranscript([10]));
    readTranscriptUsage(file, { scan: true });
    const done = transcriptUsageScansSettledForTests();
    await new Promise((resolve) => setImmediate(resolve));
    fs.writeFileSync(file, longTranscript([90]));
    invalidateSessionTranscriptMutation({ path: file, reason: "rewrite" });
    await done;
    expect(readTranscriptUsage(file)?.inputTokens).toBeUndefined();
    expect((await settled())?.inputTokens).toBe(90);
  });

  test("answers without a figure whose last line is out of reach, rather than guess it", () => {
    fs.writeFileSync(file, longTranscript([10]));
    expect(readTranscriptUsage(file)).toBeNull();
    // The provider of this line depends on the one before it, which is out of reach.
    fs.appendFileSync(file, `${turn(5, { provider: undefined })}\n`);
    expect(readTranscriptUsage(file)).toEqual({ totalTokens: 5, totalTokensFresh: true });
  });

  test("a file that goes away while it waits breaks nothing", async () => {
    fs.writeFileSync(file, longTranscript([10]));
    readTranscriptUsage(file, { scan: true });
    fs.rmSync(file);
    await transcriptUsageScansSettledForTests();
    expect(() => readTranscriptUsage(file)).toThrow(/ENOENT/);
  });

  test("a spent budget reads nothing and asks for nothing", async () => {
    fs.writeFileSync(file, longTranscript([10, 20]));
    const budget = { remaining: 0 };
    expect(readTranscriptUsage(file, { budget, scan: true })).toBeNull();
    await transcriptUsageScansSettledForTests();
    expect(readTranscriptUsage(file)?.inputTokens).toBeUndefined();
  });
});
