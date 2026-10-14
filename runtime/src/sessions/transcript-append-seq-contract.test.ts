import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every appended entry that is broadcast keeps its `messageSeq`.
 *
 * WHY THIS EXISTS. The bounded tail writer may place an entry without a
 * sequence seed, and that is deliberate: it is the 0.3.196 fix, where a project
 * notice held the loop for 1170 ms on a 96 MB transcript to learn a number the
 * append did not need. A seed is an accelerator, and losing one costs an
 * accelerator.
 *
 * It is not an accelerator for everybody. `messageSeq` travels in the
 * `session.message` payload; the UI orders live messages by it and the SSE
 * history stream waits on it. When the per-turn writers moved onto the bounded
 * path they inherited the unseeded append along with it, and the result was
 * three reds in the full battery that no test in the lane could see -- two
 * broadcasts arriving with `messageSeq: undefined`, and a history stream that
 * waited 360 seconds for one that was never coming.
 *
 * The raw sequence is a count of every sequence-consuming entry from the START
 * of the file, so no tail window can ever answer it: the fix is not a cleverer
 * read but a refusal. A writer on the broadcast path takes the whole-file path
 * when the seed is missing, which seeds the cache on its way through, so the
 * cost is one read on a cold transcript rather than one per append.
 *
 * A FRESH SESSION IS THE CASE THAT BROKE, and it is the case here: nothing has
 * seeded it, so an unseeded append is not a rare race but the certainty.
 */

const emitted: Array<Record<string, unknown>> = [];

vi.mock("./transcript-events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transcript-events.js")>();
  return {
    ...actual,
    emitSessionTranscriptUpdate: (update: Record<string, unknown>) => {
      emitted.push(update);
      return actual.emitSessionTranscriptUpdate(update as never);
    },
  };
});

/**
 * Every refusal the bounded writer issues, for any caller in this process. The
 * delivery mirror reports its refusal only to its log, so the control that the
 * tail writer really did refuse for want of a seed -- rather than the case
 * passing because a seed happened to be there -- is read here.
 */
const tailFallbacks: string[] = [];

vi.mock("./transcript-tail-append.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transcript-tail-append.js")>();
  return {
    ...actual,
    appendTranscriptEntryByTail: (params: Parameters<typeof actual.appendTranscriptEntryByTail>[0]) =>
      actual.appendTranscriptEntryByTail({
        ...params,
        onFallback: (reason) => {
          tailFallbacks.push(reason);
          params.onFallback?.(reason);
        },
      }),
  };
});

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "seq-contract-"));
const previousEnv = { HOME: process.env.HOME, PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR };
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { appendInjectedAssistantMessageToTranscript, appendInjectedUserMessageToTranscript } =
  await import("../gateway/server-methods/chat-transcript-inject.js");
const { appendAssistantMessageToSessionTranscript } = await import("../config/sessions/transcript.js");
const { clearSessionStoreCacheForTest } = await import("../config/sessions/store.js");
const { resetSessionTranscriptSeqSeedCacheForTest } = await import("./transcript-seq.js");
const { CURRENT_SESSION_VERSION } = await import("@earendil-works/pi-coding-agent/core/session-manager");

let transcriptIndex = 0;

/** A transcript nothing in this process has seeded: header only, on disk. */
function freshTranscript(): string {
  transcriptIndex += 1;
  const file = path.join(tempHome, `fresh-${transcriptIndex}.jsonl`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      type: "session",
      id: "00000000-0000-4000-8000-000000000000",
      version: CURRENT_SESSION_VERSION,
      cwd: tempHome,
      timestamp: new Date(0).toISOString(),
    })}\n`,
  );
  return file;
}

function lastEmit(): Record<string, unknown> {
  return emitted[emitted.length - 1] ?? {};
}

beforeEach(() => {
  emitted.length = 0;
  tailFallbacks.length = 0;
  resetSessionTranscriptSeqSeedCacheForTest();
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

describe("a broadcast append carries its sequence", () => {
  it("gives an injected assistant entry a messageSeq on an unseeded transcript", () => {
    const file = freshTranscript();
    const result = appendInjectedAssistantMessageToTranscript({ transcriptPath: file, message: "hello" });

    expect(result.ok).toBe(true);
    // The tail writer really did refuse for want of a seed, or this case is
    // passing for the wrong reason: it would also pass if the writer had simply
    // found one.
    expect(result.tailFallbackReason).toBe("sequence_seed_unavailable");
    expect(lastEmit().messageSeq).toBe(1);
  });

  it("gives a keyed user inject a messageSeq on an unseeded transcript", () => {
    const file = freshTranscript();
    const result = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      sessionKey: "agent:main:seq-contract",
      message: "hello",
    });

    expect(result.ok).toBe(true);
    expect(result.tailFallbackReason).toBe("sequence_seed_unavailable");
    expect(lastEmit().messageSeq).toBe(1);
  });

  it("keeps numbering through the appends that follow, now the cache is seeded", () => {
    const file = freshTranscript();
    appendInjectedAssistantMessageToTranscript({ transcriptPath: file, message: "one" });
    expect(lastEmit().messageSeq).toBe(1);

    // The whole-file path seeded the cache on its way through, so this one is
    // bounded AND numbered -- which is the whole point of falling back rather
    // than emitting without a sequence.
    const second = appendInjectedAssistantMessageToTranscript({ transcriptPath: file, message: "two" });
    expect(second.tailFallbackReason).toBeUndefined();
    expect(lastEmit().messageSeq).toBe(2);

    const third = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      sessionKey: "agent:main:seq-contract-2",
      message: "three",
    });
    expect(third.tailFallbackReason).toBeUndefined();
    expect(lastEmit().messageSeq).toBe(3);
  });

  it("still lets a system entry append unseeded, which is the 0.3.196 decision", () => {
    // The one caller that opted into losing the sequence rather than holding the
    // loop for it. Narrowing the exception to it is the fix; removing it would
    // put the 1170 ms notice back.
    const file = freshTranscript();
    const result = appendInjectedUserMessageToTranscript({
      transcriptPath: file,
      message: "a notice",
      tailAppend: true,
      system: { type: "notice" },
    });

    expect(result.ok).toBe(true);
    expect(result.tailFallbackReason).toBeUndefined();
    expect(lastEmit().messageSeq).toBeUndefined();
    // And the entry really is on disk: the sequence is what was given up here,
    // never the append.
    expect(fs.readFileSync(file, "utf-8").trimEnd().split("\n")).toHaveLength(2);
  });

  it("gives the delivery mirror's first reply on a fresh session a messageSeq", async () => {
    // The third broadcast site, and the one no case above reaches: the outbound
    // delivery mirror in `config/sessions/transcript.ts`, which runs on every
    // turn that sends a message to a channel. Its transcript does not exist
    // until the mirror writes the header itself, so nothing can have seeded it;
    // this is the shape the gateway's `session.message` pin went red on.
    // The store's own layout, so the key's namespace and the store's agree, and
    // a cache reset so this freshly written sessions.json is the one imported.
    const storeDir = path.join(fs.mkdtempSync(path.join(tempHome, "mirror-")), "agents", "main", "sessions");
    fs.mkdirSync(storeDir, { recursive: true });
    const storePath = path.join(storeDir, "sessions.json");
    const sessionKey = "agent:main:seq-contract-mirror";
    clearSessionStoreCacheForTest();
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [sessionKey]: { sessionId: "seq-contract-mirror", chatType: "direct", channel: "discord" },
      }),
    );

    const first = await appendAssistantMessageToSessionTranscript({ sessionKey, text: "first reply", storePath });
    expect(first.ok).toBe(true);
    // The tail writer refused for want of a seed and the whole-file path
    // answered, or this case is passing for the wrong reason.
    expect(tailFallbacks).toEqual(["sequence_seed_unavailable"]);
    expect(lastEmit().sessionKey).toBe(sessionKey);
    expect(lastEmit().messageSeq).toBe(1);

    // The whole-file path seeded the cache on its way through: the second reply
    // is bounded AND numbered.
    tailFallbacks.length = 0;
    const second = await appendAssistantMessageToSessionTranscript({ sessionKey, text: "second reply", storePath });
    expect(second.ok).toBe(true);
    expect(tailFallbacks).toEqual([]);
    expect(lastEmit().messageSeq).toBe(2);
  });
});
