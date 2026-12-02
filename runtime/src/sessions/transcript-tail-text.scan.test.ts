import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  scanTranscriptTailChunks,
  TRANSCRIPT_TAIL_TEXT_BYTES,
  TRANSCRIPT_TURN_START_SCAN_MAX_BYTES,
} from "./transcript-tail-text.js";
import { latestTurnStartIdOfTranscriptText } from "./turn-start-stamp.js";

const tmpDirs: string[] = [];

function makeTranscript(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-tail-scan-"));
  tmpDirs.push(dir);
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, content, "utf8");
  return file;
}

function userLine(text: string, turnStartId?: string): string {
  return JSON.stringify({
    type: "message",
    id: `u-${turnStartId ?? "none"}`,
    message: {
      role: "user",
      content: [{ type: "text", text }],
      ...(turnStartId ? { playerOneTurnStart: turnStartId } : {}),
    },
  });
}

function toolResultLine(sizeBytes: number, marker = "x"): string {
  return JSON.stringify({
    type: "message",
    id: "tr",
    message: { role: "toolResult", content: [{ type: "text", text: marker.repeat(sizeBytes) }] },
  });
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("scanTranscriptTailChunks (bounded backward scan, T-7cb0618d5c38)", () => {
  it("exports an 8 MiB hard scan cap", () => {
    expect(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES).toBe(8 * 1024 * 1024);
  });

  it("finds a turn start 1.4 MiB behind EOF (the 770d24dd restart tool-output shape)", () => {
    // 1.5 MiB of tool output after the turn start — well past the 256 KiB single-slice window, well inside 8 MiB.
    const filler = Array.from({ length: 15 }, () => toolResultLine(100 * 1024)).join("\n");
    const file = makeTranscript(
      "770d24dd",
      [userLine("older", "t-old"), userLine("resume", "ae630856"), filler].join("\n"),
    );
    const stat = fs.statSync(file);
    expect(stat.size).toBeGreaterThan(1.37 * 1024 * 1024);
    expect(stat.size).toBeLessThan(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES);

    const result = scanTranscriptTailChunks(file, latestTurnStartIdOfTranscriptText);
    expect(result).toEqual({ status: "found", value: "ae630856" });
  });

  it("carries a JSONL line (including multi-byte UTF-8) cleanly across a chunk seam", () => {
    const chunkBytes = 1024;
    const stamped = userLine("hello — 日本語 — boundary", "seam-id-1");
    // Pad after `stamped` so `stamped` straddles the 1024-byte chunk boundary from EOF.
    const trailing = toolResultLine(chunkBytes - Math.floor(Buffer.byteLength(stamped) / 2));
    const file = makeTranscript("seam", [userLine("earlier", "t-0"), stamped, trailing].join("\n"));

    const result = scanTranscriptTailChunks(file, latestTurnStartIdOfTranscriptText, {
      chunkBytes,
      maxBytes: 8 * 1024,
    });
    expect(result).toEqual({ status: "found", value: "seam-id-1" });
  });

  it("fails closed with cap-exceeded when the latest turn start is beyond the hard byte cap", () => {
    // Use a 1 MiB custom cap with 1.2 MiB of trailing tool output to prove the hard cap stops scanning.
    const maxBytes = 1024 * 1024;
    const filler = Array.from({ length: 12 }, () => toolResultLine(100 * 1024)).join("\n");
    const file = makeTranscript("over-cap", [userLine("start", "too-far"), filler].join("\n"));

    let chunksRead = 0;
    const result = scanTranscriptTailChunks(
      file,
      (text) => {
        chunksRead += 1;
        return latestTurnStartIdOfTranscriptText(text);
      },
      { chunkBytes: TRANSCRIPT_TAIL_TEXT_BYTES, maxBytes },
    );
    expect(result).toEqual({ status: "cap-exceeded" });
    expect(chunksRead).toBeLessThanOrEqual(Math.ceil(maxBytes / TRANSCRIPT_TAIL_TEXT_BYTES));
  });

  it("returns cap-exceeded at the real 8 MiB default cap when tool output exceeds 8 MiB", () => {
    const filler = Array.from({ length: 17 }, () => toolResultLine(512 * 1024)).join("\n");
    const file = makeTranscript("over-8mb", [userLine("start", "beyond-8mb"), filler].join("\n"));
    expect(fs.statSync(file).size).toBeGreaterThan(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES);

    const result = scanTranscriptTailChunks(file, latestTurnStartIdOfTranscriptText);
    expect(result).toEqual({ status: "cap-exceeded" });
  });

  it("returns exhausted when BOF is reached with no stamped turn, and unreadable for missing files", () => {
    const empty = makeTranscript("empty", "");
    expect(scanTranscriptTailChunks(empty, latestTurnStartIdOfTranscriptText)).toEqual({ status: "exhausted" });

    const unstamped = makeTranscript("unstamped", [userLine("legacy"), toolResultLine(2048)].join("\n"));
    expect(scanTranscriptTailChunks(unstamped, latestTurnStartIdOfTranscriptText)).toEqual({ status: "exhausted" });

    expect(scanTranscriptTailChunks("/nonexistent/path/missing.jsonl", latestTurnStartIdOfTranscriptText)).toEqual({
      status: "unreadable",
    });
  });
});
