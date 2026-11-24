import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_TEXT_WINDOW_MS,
  type AgentTextEventPayload,
  carriesAgentTextAttachment,
  createAgentTextCoalescer,
  isAgentTextStream,
  mergeAgentTextEventPayloads,
} from "./agent-text-coalescer.js";

function textEvent(params: {
  runId?: string;
  seq: number;
  ts?: number;
  stream?: string;
  text: string;
  delta?: string;
  mediaUrls?: string[];
  audioAsVoice?: boolean;
  sessionKey?: string;
}): AgentTextEventPayload {
  return {
    runId: params.runId ?? "run-1",
    seq: params.seq,
    ts: params.ts ?? params.seq * 1000,
    stream: params.stream ?? "assistant",
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    data: {
      text: params.text,
      delta: params.delta ?? "",
      ...(params.mediaUrls ? { mediaUrls: params.mediaUrls } : {}),
      ...(params.audioAsVoice ? { audioAsVoice: true } : {}),
    },
  };
}

describe("agent text stream classification", () => {
  it("coalesces only the two streams that restate the whole reply", () => {
    expect(isAgentTextStream("assistant")).toBe(true);
    expect(isAgentTextStream("thinking")).toBe(true);
    expect(isAgentTextStream("tool")).toBe(false);
    expect(isAgentTextStream("lifecycle")).toBe(false);
    expect(isAgentTextStream("compaction")).toBe(false);
    expect(isAgentTextStream("error")).toBe(false);
  });

  it("treats media and audio as parts the merge must not hold back", () => {
    expect(carriesAgentTextAttachment(textEvent({ seq: 1, text: "hi" }))).toBe(false);
    expect(carriesAgentTextAttachment(textEvent({ seq: 1, text: "hi", mediaUrls: ["a.png"] }))).toBe(true);
    expect(carriesAgentTextAttachment(textEvent({ seq: 1, text: "hi", audioAsVoice: true }))).toBe(true);
  });
});

describe("mergeAgentTextEventPayloads", () => {
  it("takes the later event's text, seq and ts", () => {
    const merged = mergeAgentTextEventPayloads(
      textEvent({ seq: 1, ts: 100, text: "Hel", delta: "Hel" }),
      textEvent({ seq: 2, ts: 200, text: "Hello", delta: "lo" }),
    );
    expect(merged.seq).toBe(2);
    expect(merged.ts).toBe(200);
    expect(merged.data.text).toBe("Hello");
  });

  it("concatenates the held deltas in order", () => {
    let merged = mergeAgentTextEventPayloads(null, textEvent({ seq: 1, text: "a", delta: "a" }));
    merged = mergeAgentTextEventPayloads(merged, textEvent({ seq: 2, text: "ab", delta: "b" }));
    merged = mergeAgentTextEventPayloads(merged, textEvent({ seq: 3, text: "abc", delta: "c" }));
    expect(merged.data.delta).toBe("abc");
    expect(merged.data.text).toBe("abc");
  });

  it("ends on the same string whether a consumer appends deltas or replaces with text", () => {
    const chunks = ["The ", "quick ", "brown ", "fox"];
    let full = "";
    let merged: AgentTextEventPayload | null = null;
    chunks.forEach((chunk, index) => {
      full += chunk;
      merged = mergeAgentTextEventPayloads(merged, textEvent({ seq: index + 1, text: full, delta: chunk }));
    });
    const result = merged as unknown as AgentTextEventPayload;
    expect(result.data.delta).toBe(full);
    expect(result.data.text).toBe(full);
  });

  it("unions mediaUrls in order and drops duplicates", () => {
    let merged = mergeAgentTextEventPayloads(null, textEvent({ seq: 1, text: "a", mediaUrls: ["one.png"] }));
    merged = mergeAgentTextEventPayloads(merged, textEvent({ seq: 2, text: "ab", mediaUrls: ["two.png", "one.png"] }));
    merged = mergeAgentTextEventPayloads(merged, textEvent({ seq: 3, text: "abc", mediaUrls: ["three.png"] }));
    expect(merged.data.mediaUrls).toEqual(["one.png", "two.png", "three.png"]);
  });

  it("keeps every other data field from the latest event", () => {
    const held: AgentTextEventPayload = {
      runId: "run-1",
      seq: 1,
      ts: 1,
      stream: "assistant",
      data: { text: "a", delta: "a", stale: "old" },
    };
    const next: AgentTextEventPayload = {
      runId: "run-1",
      seq: 2,
      ts: 2,
      stream: "assistant",
      sessionKey: "session-1",
      data: { text: "ab", delta: "b", fresh: "new" },
    };
    const merged = mergeAgentTextEventPayloads(held, next);
    expect(merged.data.fresh).toBe("new");
    expect(merged.data.stale).toBeUndefined();
    expect(merged.sessionKey).toBe("session-1");
  });
});

describe("createAgentTextCoalescer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createRecorder() {
    const delivered: AgentTextEventPayload[] = [];
    const deliver = (payload: AgentTextEventPayload) => {
      delivered.push(payload);
    };
    return { delivered, deliver };
  }

  it("delivers the first event of a quiet run immediately", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "Hel", delta: "Hel" }), deliver);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.data.text).toBe("Hel");
  });

  it("holds the events inside a window and delivers one merged event at the trailing edge", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.push(textEvent({ seq: 2, text: "ab", delta: "b" }), deliver);
    coalescer.push(textEvent({ seq: 3, text: "abc", delta: "c" }), deliver);
    coalescer.push(textEvent({ seq: 4, text: "abcd", delta: "d" }), deliver);
    expect(delivered).toHaveLength(1);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.data.text).toBe("abcd");
    expect(delivered[1]?.data.delta).toBe("bcd");
    expect(delivered[1]?.seq).toBe(4);
  });

  it("an event carrying media goes out at once, merged with what is held", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.push(textEvent({ seq: 2, text: "ab", delta: "b" }), deliver);
    coalescer.push(textEvent({ seq: 3, text: "abc", delta: "c", mediaUrls: ["pic.png"] }), deliver);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.data.text).toBe("abc");
    expect(delivered[1]?.data.delta).toBe("bc");
    expect(delivered[1]?.data.mediaUrls).toEqual(["pic.png"]);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS * 2);
    expect(delivered).toHaveLength(2);
  });

  it("an event carrying audio goes out at once", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.push(textEvent({ seq: 2, text: "ab", delta: "b", audioAsVoice: true }), deliver);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.data.audioAsVoice).toBe(true);
  });

  it("a change of stream sends the held text first and whole, then the new stream's chunk at once", () => {
    const coalescer = createAgentTextCoalescer();
    const out: AgentTextEventPayload[] = [];
    const deliver = (payload: AgentTextEventPayload) => out.push(payload);
    const frame = (stream: string, seq: number, text: string, delta: string): AgentTextEventPayload => ({
      runId: "run-1",
      seq,
      stream,
      ts: seq,
      data: { text, delta },
    });
    coalescer.push(frame("assistant", 1, "Hello", "Hello"), deliver);
    coalescer.push(frame("assistant", 2, "Hello world.", " world."), deliver);
    coalescer.push(frame("thinking", 3, "Let me check", "Let me check"), deliver);
    expect(out.map((p) => `${p.stream}:${String(p.data.text)}:${String(p.data.delta)}`)).toEqual([
      "assistant:Hello:Hello",
      "assistant:Hello world.: world.",
      "thinking:Let me check:Let me check",
    ]);

    // And back again: held thinking is not swallowed by the text that follows.
    coalescer.push(frame("thinking", 4, "Let me check it", " it"), deliver);
    coalescer.push(frame("assistant", 5, "Hello world. Done.", " Done."), deliver);
    expect(out.slice(3).map((p) => `${p.stream}:${String(p.data.text)}:${String(p.data.delta)}`)).toEqual([
      "thinking:Let me check it: it",
      "assistant:Hello world. Done.: Done.",
    ]);
    coalescer.flush("run-1");
    expect(out).toHaveLength(5);
  });

  it("never carries one stream's delta or media into the other", () => {
    const held: AgentTextEventPayload = {
      runId: "r",
      seq: 1,
      stream: "assistant",
      ts: 1,
      data: { text: "a", delta: "a" },
    };
    const next: AgentTextEventPayload = {
      runId: "r",
      seq: 2,
      stream: "thinking",
      ts: 2,
      data: { text: "t", delta: "t" },
    };
    expect(mergeAgentTextEventPayloads(held, next)).toBe(next);
  });

  it("flush sends what is held right away", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.push(textEvent({ seq: 2, text: "ab", delta: "b" }), deliver);
    coalescer.flush("run-1");
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.data.text).toBe("ab");
  });

  it("flush clears the trailing timer, so nothing is delivered twice", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.push(textEvent({ seq: 2, text: "ab", delta: "b" }), deliver);
    coalescer.flush("run-1");
    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS * 4);
    expect(delivered).toHaveLength(2);
    expect(coalescer.pendingRunCount()).toBe(0);
  });

  it("flush on a run holding nothing delivers nothing and reopens the leading edge", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.flush("run-1");
    expect(delivered).toHaveLength(1);
    coalescer.push(textEvent({ seq: 2, text: "ab", delta: "b" }), deliver);
    expect(delivered).toHaveLength(2);
  });

  it("keeps the runs independent", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ runId: "run-1", seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.push(textEvent({ runId: "run-2", seq: 1, text: "x", delta: "x" }), deliver);
    coalescer.push(textEvent({ runId: "run-1", seq: 2, text: "ab", delta: "b" }), deliver);
    coalescer.push(textEvent({ runId: "run-2", seq: 2, text: "xy", delta: "y" }), deliver);
    expect(delivered.map((event) => event.data.text)).toEqual(["a", "x"]);

    coalescer.flush("run-1");
    expect(delivered.map((event) => event.data.text)).toEqual(["a", "x", "ab"]);
    expect(coalescer.pendingRunCount()).toBe(1);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    expect(delivered.map((event) => event.data.text)).toEqual(["a", "x", "ab", "xy"]);
  });

  it("drop forgets a run without delivering what it held", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.push(textEvent({ seq: 2, text: "ab", delta: "b" }), deliver);
    coalescer.drop("run-1");
    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS * 4);
    expect(delivered).toHaveLength(1);
    expect(coalescer.pendingRunCount()).toBe(0);
  });

  it("a run that never ends keeps no state one idle window after its last chunk", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    coalescer.push(textEvent({ seq: 1, text: "a", delta: "a" }), deliver);
    coalescer.push(textEvent({ seq: 2, text: "ab", delta: "b" }), deliver);
    expect(coalescer.pendingRunCount()).toBe(1);

    // One window delivers the trailing merge, the next finds nothing held.
    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    expect(delivered).toHaveLength(2);
    expect(coalescer.pendingRunCount()).toBe(1);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    expect(delivered).toHaveLength(2);
    expect(coalescer.pendingRunCount()).toBe(0);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS * 10);
    expect(delivered).toHaveLength(2);
    expect(coalescer.pendingRunCount()).toBe(0);
  });

  it("holds no more than one window's worth, whatever the chunk rate", () => {
    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    let text = "";
    for (let index = 0; index < 40; index += 1) {
      text += "x";
      coalescer.push(textEvent({ seq: index + 1, text, delta: "x" }), deliver);
      vi.advanceTimersByTime(10);
    }
    coalescer.flush("run-1");
    // 400 ms of chunks at the leading edge plus two trailing windows plus the
    // flush: five frames at most, not forty.
    expect(delivered.length).toBeLessThanOrEqual(5);
    expect(delivered.at(-1)?.data.text).toBe(text);
    expect(delivered.map((event) => event.data.delta).join("")).toBe(text);
  });

  it("measures what one watching tab still pays with eight runs streaming at once", () => {
    // The global `agent` text broadcast reaches every socket whatever chat the
    // client has open, so a tab watching one chat pays for every run in flight.
    // Coalescing cuts the per-run cost; it cannot cut the fan-out.
    const RUN_COUNT = 8;
    const REPLY_CHARS = 8_000;
    const CHUNK_CHARS = 16;
    const REPLY_MS = 20_000;
    const chunkCount = REPLY_CHARS / CHUNK_CHARS;
    const gapMs = REPLY_MS / chunkCount;

    const bytesOf = (payloads: AgentTextEventPayload[]): number =>
      payloads.reduce((total, payload) => total + Buffer.byteLength(JSON.stringify(payload), "utf8"), 0);

    const runIds = Array.from({ length: RUN_COUNT }, (_, index) => `run-${index}`);
    const watched = runIds[0];
    const texts = new Map(runIds.map((runId) => [runId, ""]));
    const raw: AgentTextEventPayload[] = [];

    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    for (let index = 0; index < chunkCount; index += 1) {
      for (const runId of runIds) {
        const chunk = "x".repeat(CHUNK_CHARS);
        const text = `${texts.get(runId) ?? ""}${chunk}`;
        texts.set(runId, text);
        const event = textEvent({
          runId,
          seq: index + 1,
          ts: Math.round(index * gapMs),
          text,
          delta: chunk,
          sessionKey: `session-${runId}`,
        });
        raw.push(event);
        coalescer.push(event, deliver);
      }
      vi.advanceTimersByTime(gapMs);
    }
    for (const runId of runIds) {
      coalescer.flush(runId);
    }

    const before = { events: raw.length, bytes: bytesOf(raw) };
    const after = { events: delivered.length, bytes: bytesOf(delivered) };
    const watchedOnly = delivered.filter((event) => event.runId === watched);
    const useful = { events: watchedOnly.length, bytes: bytesOf(watchedOnly) };
    console.log(
      `[wire] ${RUN_COUNT} runs x 8,000-char reply, one tab watching one of them: ` +
        `before ${before.events} events / ${before.bytes} bytes; ` +
        `after coalescing ${after.events} events / ${after.bytes} bytes; ` +
        `of which the watched chat ${useful.events} events / ${useful.bytes} bytes ` +
        `(${(((after.bytes - useful.bytes) / after.bytes) * 100).toFixed(1)}% of what remains is for chats the tab is not looking at)`,
    );

    expect(before.events).toBe(RUN_COUNT * chunkCount);
    expect(after.bytes).toBeLessThan(before.bytes / 3);
    // Every run is coalesced on its own window, so the surviving traffic is
    // still shared out evenly and the watched chat is a small part of it.
    expect(useful.bytes).toBeLessThan(after.bytes / 4);
    expect(delivered.filter((event) => event.runId === watched).at(-1)?.data.text).toBe(texts.get(watched));
  });

  it("measures the wire cost of an 8,000-character reply", () => {
    const REPLY_CHARS = 8_000;
    const CHUNK_CHARS = 16;
    const REPLY_MS = 20_000;
    const chunkCount = REPLY_CHARS / CHUNK_CHARS;
    const gapMs = REPLY_MS / chunkCount;

    const events: AgentTextEventPayload[] = [];
    let text = "";
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = "x".repeat(CHUNK_CHARS);
      text += chunk;
      events.push(
        textEvent({ seq: index + 1, ts: Math.round(index * gapMs), text, delta: chunk, sessionKey: "session-1" }),
      );
    }

    const bytesOf = (payloads: AgentTextEventPayload[]): number =>
      payloads.reduce((total, payload) => total + Buffer.byteLength(JSON.stringify(payload), "utf8"), 0);

    const coalescer = createAgentTextCoalescer();
    const { delivered, deliver } = createRecorder();
    for (const event of events) {
      coalescer.push(event, deliver);
      vi.advanceTimersByTime(gapMs);
    }
    coalescer.flush("run-1");

    const before = { events: events.length, bytes: bytesOf(events) };
    const after = { events: delivered.length, bytes: bytesOf(delivered) };
    // Printed so the figures in the lane report come from a run, not a model.
    console.log(
      `[wire] 8,000-char reply, ${CHUNK_CHARS}-char chunks over ${REPLY_MS / 1000}s: ` +
        `before ${before.events} events / ${before.bytes} bytes; ` +
        `after ${after.events} events / ${after.bytes} bytes ` +
        `(${((after.bytes / before.bytes) * 100).toFixed(1)}% of the bytes)`,
    );

    expect(before.events).toBe(500);
    expect(after.events).toBeLessThanOrEqual(chunkCount / 3);
    expect(after.bytes).toBeLessThan(before.bytes / 3);
    // Nothing is lost: the last frame still carries the whole reply, and a
    // consumer that appends deltas lands on the same string.
    expect(delivered.at(-1)?.data.text).toBe(text);
    expect(delivered.map((event) => event.data.delta).join("")).toBe(text);
  });
});

describe("flushSession", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends what every run of that session holds, and nothing of another session's runs", () => {
    const coalescer = createAgentTextCoalescer();
    const delivered: AgentTextEventPayload[] = [];
    const deliver = (event: AgentTextEventPayload) => delivered.push(event);
    const a1 = { runId: "run-a1", sessionKey: "agent:main:a" };
    const a2 = { runId: "run-a2", sessionKey: "agent:main:a" };
    const b = { runId: "run-b", sessionKey: "agent:main:b" };
    for (const run of [a1, a2, b]) {
      coalescer.push(textEvent({ ...run, seq: 1, text: "Hi", delta: "Hi" }), deliver);
      coalescer.push(textEvent({ ...run, seq: 2, text: "Hi there", delta: " there" }), deliver);
    }
    expect(delivered.map((event) => `${event.runId}:${event.seq}`)).toEqual(["run-a1:1", "run-a2:1", "run-b:1"]);

    coalescer.flushSession("agent:main:a");

    expect(delivered.slice(3).map((event) => `${event.runId}:${event.seq}`)).toEqual(["run-a1:2", "run-a2:2"]);
    expect(coalescer.pendingRunCount()).toBe(1);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    // Session B's held text kept its own window and went out on its own timer.
    expect(delivered.slice(5).map((event) => `${event.runId}:${event.seq}`)).toEqual(["run-b:2"]);
  });

  it("sends nothing when nothing is held", () => {
    const coalescer = createAgentTextCoalescer();
    const delivered: AgentTextEventPayload[] = [];
    const deliver = (event: AgentTextEventPayload) => delivered.push(event);
    coalescer.push(textEvent({ runId: "run-a", sessionKey: "agent:main:a", seq: 1, text: "Hi" }), deliver);
    expect(delivered).toHaveLength(1);

    coalescer.flushSession("agent:main:a");
    coalescer.flushSession("agent:main:unknown");

    expect(delivered).toHaveLength(1);
  });
});
