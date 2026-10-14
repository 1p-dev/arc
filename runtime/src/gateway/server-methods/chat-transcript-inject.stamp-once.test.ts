import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A keyed inject allocates ONE turn number, even when the bounded write is
 * refused after the bounded stamp has already run.
 *
 * The keyed path now has two bounded halves with separate refusal conditions:
 * `readTranscriptTailBranch` serves the stamp, `appendTranscriptEntryByTail`
 * places the entry. The stamp allocates from the `session_turn_state` latch and
 * increments it, so a fallback that re-stamps from scratch burns the number the
 * first call took and leaves a hole in the session's turns. The gap would be
 * cosmetic rather than corrupting, which is exactly why nothing else would ever
 * have caught it.
 *
 * Forced here by making the writer refuse while the reader succeeds -- a
 * combination the two agree on in practice, and one no fixture could produce
 * from the file alone.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "inject-stamp-once-"));
const previousEnv = { HOME: process.env.HOME, PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR };
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

/** Flipped per case: the bounded writer refuses, the whole-file path runs. */
let refuseTailWrite = false;

vi.mock("../../sessions/transcript-tail-append.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/transcript-tail-append.js")>();
  return {
    ...actual,
    appendTranscriptEntryByTail: (params: Parameters<typeof actual.appendTranscriptEntryByTail>[0]) => {
      if (refuseTailWrite) {
        params.onFallback?.("header_not_current");
        return null;
      }
      return actual.appendTranscriptEntryByTail(params);
    },
  };
});

const { appendInjectedAssistantMessageToTranscript, appendInjectedUserMessageToTranscript } =
  await import("./chat-transcript-inject.js");
const { CURRENT_SESSION_VERSION } = await import("@earendil-works/pi-coding-agent/core/session-manager");

let transcriptIndex = 0;

function seedTranscript(entryCount: number, startingTurnNo: number): string {
  transcriptIndex += 1;
  const file = path.join(tempHome, `transcript-${transcriptIndex}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "session",
      id: "00000000-0000-4000-8000-000000000000",
      version: CURRENT_SESSION_VERSION,
      cwd: tempHome,
      timestamp: new Date(0).toISOString(),
    }),
  ];
  let parentId: string | null = null;
  for (let index = 0; index < entryCount; index += 1) {
    const id = `entry-${index}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date(1000 + index).toISOString(),
        message: { role: "user", content: "hello", playerOneTurn: startingTurnNo + index },
      }),
    );
    parentId = id;
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

function stampOf(result: { message?: Record<string, unknown> }): unknown {
  return result.message?.playerOneTurn;
}

beforeEach(() => {
  refuseTailWrite = false;
});

afterAll(() => {
  process.env.HOME = previousEnv.HOME;
  if (previousEnv.PLAYER_ONE_STATE_DIR === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousEnv.PLAYER_ONE_STATE_DIR;
  }
  fs.rmSync(tempHome, { recursive: true, force: true });
});

describe("a keyed inject allocates one turn number", () => {
  it("stamps from the tail branch and writes through the tail, taking one number", () => {
    const file = seedTranscript(5, 10);
    // Seed the sequence cache: a transcript nothing has touched sends every
    // writer on the broadcast path down the whole-file route for its raw
    // sequence, and the bounded path is what this case is about. An assistant
    // entry carries no turn stamp, so the floor stays where the fixture put it.
    expect(appendInjectedAssistantMessageToTranscript({ transcriptPath: file, message: "prime" }).ok).toBe(true);
    const result = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      sessionKey: "agent:main:stamp-bounded",
      message: "first",
    });

    expect(result.ok).toBe(true);
    expect(result.tailFallbackReason).toBeUndefined();
    // The floor the tail scan read out of the fixture is 14, so the allocation
    // is the next one.
    expect(stampOf(result)).toBe(15);
  });

  it("does not take a second number when the write falls back after the stamp", () => {
    const file = seedTranscript(5, 10);
    expect(appendInjectedAssistantMessageToTranscript({ transcriptPath: file, message: "prime" }).ok).toBe(true);
    refuseTailWrite = true;

    const result = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      sessionKey: "agent:main:stamp-fallback",
      message: "first",
    });

    expect(result.ok).toBe(true);
    // The write really did fall back, or this case proves nothing.
    expect(result.tailFallbackReason).toBe("header_not_current");
    expect(stampOf(result)).toBe(15);

    // And what landed on disk carries that number, not a second allocation.
    const lines = fs.readFileSync(file, "utf-8").trimEnd().split("\n");
    const written = JSON.parse(lines[lines.length - 1] ?? "{}") as {
      message?: { playerOneTurn?: unknown; content?: unknown };
    };
    expect(written.message?.content).toBe("first");
    expect(written.message?.playerOneTurn).toBe(15);

    // The latch moved by exactly one, so the next inject on this session gets
    // 16 rather than 17 -- which is the hole this guards against.
    refuseTailWrite = false;
    const next = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      sessionKey: "agent:main:stamp-fallback",
      message: "second",
    });
    expect(next.ok).toBe(true);
    expect(stampOf(next)).toBe(16);
  });
});
