import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deliverNodeProcessStreamEvent,
  nodeProcessStreamCount,
  registerNodeProcessStream,
  resetNodeProcessStreamsForTests,
  type NodeProcessStreamListener,
} from "./node-process-streams.js";
import { SIDEKICK_PROCESS_STREAM_EXIT_EVENT, SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT } from "./sidekick-process-stream.js";

const OUT = SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT;
const EXIT = SIDEKICK_PROCESS_STREAM_EXIT_EVENT;

function listener(nodeId = "node-a") {
  const output: string[] = [];
  const exits: unknown[] = [];
  const broken: string[] = [];
  const entry: NodeProcessStreamListener = {
    nodeId,
    onOutput: (stream, data) => {
      output.push(`${stream}:${Buffer.from(data).toString()}`);
    },
    onExit: (exit) => exits.push(exit),
    onBroken: (why) => broken.push(why),
  };
  return { entry, output, exits, broken };
}

const chunk = (seq: number, text: string, stream = "stdout") => ({
  streamId: "s1",
  seq,
  stream,
  data: Buffer.from(text).toString("base64"),
});

afterEach(() => {
  resetNodeProcessStreamsForTests();
});

describe("node process streams", () => {
  it("hands output on in order and drops a seq it has already had", async () => {
    const seen = listener();
    registerNodeProcessStream("s1", seen.entry);
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, chunk(1, "one"))).toBe("delivered");
    // The companion resends an event whose answer a drop lost.
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, chunk(1, "one"))).toBe("delivered");
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, chunk(2, "warn", "stderr"))).toBe("delivered");
    expect(seen.output).toEqual(["stdout:one", "stderr:warn"]);
    expect(
      await deliverNodeProcessStreamEvent("node-a", EXIT, { streamId: "s1", seq: 3, exitCode: 0, reason: "exited" }),
    ).toBe("delivered");
    expect(seen.exits).toEqual([{ exitCode: 0, signal: null, reason: "exited" }]);
    // The exit releases the id: anything after it is not this gateway's.
    expect(nodeProcessStreamCount()).toBe(0);
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, chunk(4, "late"))).toBe("unknown");
  });

  it("ends a stream with a gap rather than hand on one with bytes missing", async () => {
    const seen = listener();
    registerNodeProcessStream("s1", seen.entry);
    await deliverNodeProcessStreamEvent("node-a", OUT, chunk(1, "one"));
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, chunk(3, "three"))).toBe("unknown");
    expect(seen.broken).toHaveLength(1);
    expect(seen.output).toEqual(["stdout:one"]);
    expect(nodeProcessStreamCount()).toBe(0);
  });

  it("answers unknown for an id nobody registered, and for another computer's stream", async () => {
    const seen = listener("node-a");
    registerNodeProcessStream("s1", seen.entry);
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, { ...chunk(1, "x"), streamId: "other" })).toBe("unknown");
    // A second computer naming the first one's stream injects nothing.
    expect(await deliverNodeProcessStreamEvent("node-b", OUT, chunk(1, "injected"))).toBe("unknown");
    expect(seen.output).toEqual([]);
    // And it did not move the series on: the real first event still lands.
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, chunk(1, "real"))).toBe("delivered");
    expect(seen.output).toEqual(["stdout:real"]);
  });

  it("refuses an event the contract does not allow, and ids that are not ids", async () => {
    const seen = listener();
    registerNodeProcessStream("s1", seen.entry);
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, { streamId: "s1", seq: 0, data: "" })).toBe("unknown");
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, { streamId: "s1", seq: "1", data: "" })).toBe("unknown");
    const oversized = { streamId: "s1", seq: 1, data: "A".repeat(200_000) };
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, oversized)).toBe("unknown");
    expect(seen.broken).toHaveLength(1);
    for (const bad of ["", "../x", "a b", "x".repeat(65)]) {
      expect(() => registerNodeProcessStream(bad, listener().entry), bad).toThrow();
    }
  });

  it("will not register one id twice, and a release only drops its own registration", () => {
    const first = listener();
    const release = registerNodeProcessStream("s1", first.entry);
    expect(() => registerNodeProcessStream("s1", listener().entry)).toThrow();
    release();
    const second = registerNodeProcessStream("s1", listener().entry);
    release();
    expect(nodeProcessStreamCount()).toBe(1);
    second();
    expect(nodeProcessStreamCount()).toBe(0);
  });

  it("holds the node event's answer while the reader is behind", async () => {
    let letGo: () => void = () => {};
    const seen = listener();
    seen.entry.onOutput = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          letGo = resolve;
        }),
    );
    registerNodeProcessStream("s1", seen.entry);
    let answered = false;
    const pending = deliverNodeProcessStreamEvent("node-a", OUT, chunk(1, "big")).then(() => {
      answered = true;
    });
    await Promise.resolve();
    expect(answered).toBe(false);
    letGo();
    await pending;
    expect(answered).toBe(true);
  });
});
