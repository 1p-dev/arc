import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { transcriptHasIdempotencyKey } from "./system-entry.js";

// The idempotency check now reads only the trailing 1 MB of large transcripts
// (whole file when smaller). Safe because every appendSystemEntry key is
// run-scoped, so a duplicate is always written by the same run and sits near the
// tail. These tests lock the read behaviour: recent keys are found in a huge
// transcript, malformed lines are skipped, and the 1 MB bound is documented.
describe("transcriptHasIdempotencyKey", () => {
  const dirs: string[] = [];

  const entry = (key?: string, pad = ""): string =>
    JSON.stringify({
      message: { role: "user", content: `x${pad}`, ...(key ? { idempotencyKey: key } : {}) },
    });

  const writeTranscript = (lines: string[]): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-idem-"));
    dirs.push(dir);
    const file = path.join(dir, "session.jsonl");
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    return file;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  });

  it("finds / misses a key in a small transcript", () => {
    const file = writeTranscript([entry(), entry("run-1:system-error"), entry()]);
    expect(transcriptHasIdempotencyKey(file, "run-1:system-error")).toBe(true);
    expect(transcriptHasIdempotencyKey(file, "run-2:system-error")).toBe(false);
  });

  it("finds a recent key in the tail of a multi-MB transcript", () => {
    // ~1.5 MB of filler, then the recent same-run key near the very end.
    const filler = Array.from({ length: 1500 }, () => entry(undefined, "y".repeat(1000)));
    const file = writeTranscript([...filler, entry("recent:system-error"), entry()]);
    expect(fs.statSync(file).size).toBeGreaterThan(1024 * 1024);
    expect(transcriptHasIdempotencyKey(file, "recent:system-error")).toBe(true);
  });

  it("does not scan beyond the 1 MB tail window (documents the bound)", () => {
    // 'ancient' is >1 MB back -- outside the window, so not found. Harmless in
    // practice: real dedup only guards same-run duplicates, which are recent.
    const filler = Array.from({ length: 1500 }, () => entry(undefined, "z".repeat(1000)));
    const file = writeTranscript([entry("ancient:system-error"), ...filler]);
    expect(fs.statSync(file).size).toBeGreaterThan(1024 * 1024);
    expect(transcriptHasIdempotencyKey(file, "ancient:system-error")).toBe(false);
  });

  it("skips a malformed line and still finds a later key", () => {
    const file = writeTranscript(["{ not valid json", entry("after-bad:system-error")]);
    expect(transcriptHasIdempotencyKey(file, "after-bad:system-error")).toBe(true);
  });

  it("returns false for a missing transcript file", () => {
    expect(transcriptHasIdempotencyKey(path.join(os.tmpdir(), "nope-does-not-exist.jsonl"), "k")).toBe(
      false,
    );
  });
});
