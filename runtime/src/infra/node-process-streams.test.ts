import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  deliverNodeProcessStreamEvent,
  endAllNodeProcessStreams,
  nodeProcessStreamCount,
  registerNodeProcessStream,
  resetNodeProcessStreamsForTests,
  type NodeProcessStreamListener,
} from "./node-process-streams.js";
import {
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
  SIDEKICK_PROCESS_STREAM_RELAY_EVENT,
} from "./sidekick-process-stream.js";

const OUT = SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT;
const RELAY = SIDEKICK_PROCESS_STREAM_RELAY_EVENT;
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

  it("answers a resend of the held event only when it is, and ends a stream whose next event will not wait", async () => {
    let letGo: () => void = () => {};
    const seen = listener();
    let calls = 0;
    seen.entry.onOutput = () => {
      calls += 1;
      return new Promise<void>((resolve) => {
        letGo = resolve;
      });
    };
    registerNodeProcessStream("s1", seen.entry);
    const first = deliverNodeProcessStreamEvent("node-a", OUT, chunk(1, "big"));
    // The companion's request timed out and it sends the same event again:
    // that answer waits too, so it does not move on.
    let resendAnswered = false;
    const resend = deliverNodeProcessStreamEvent("node-a", OUT, chunk(1, "big")).then((answer) => {
      resendAnswered = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resendAnswered).toBe(false);
    expect(calls).toBe(1);
    letGo();
    expect(await first).toBe("delivered");
    expect(await resend).toBe("delivered");

    // A companion that sends the next event while one is held is ending its
    // own stream: the gateway's memory is not its to grow.
    registerNodeProcessStream("s2", seen.entry);
    void deliverNodeProcessStreamEvent("node-a", OUT, { ...chunk(1, "held"), streamId: "s2" });
    expect(await deliverNodeProcessStreamEvent("node-a", OUT, { ...chunk(2, "pushed"), streamId: "s2" })).toBe(
      "unknown",
    );
    expect(seen.broken).toHaveLength(1);
    letGo();
  });

  it("passes on only an end reason the contract names", async () => {
    const seen = listener();
    registerNodeProcessStream("s1", seen.entry);
    const forged = { streamId: "s1", seq: 1, exitCode: 0, reason: "exited\nlvl=error evt=forged" };
    await deliverNodeProcessStreamEvent("node-a", EXIT, forged);
    expect(seen.exits).toEqual([{ exitCode: 0, signal: null, reason: "unknown" }]);
  });

  it("takes only lowercase stream ids", () => {
    expect(() => registerNodeProcessStream("Upper-Case", listener().entry)).toThrow();
    expect(() => registerNodeProcessStream("lower-case-1", listener().entry)).not.toThrow();
  });

  it("detaches stream listener callbacks from an ambient role: node gateway request scope (T-1211)", async () => {
    const seenScopes: Record<string, Array<PluginRuntimeGatewayRequestScope | undefined>> = {
      output: [],
      relay: [],
      exit: [],
      broken: [],
    };
    const nodeScope: PluginRuntimeGatewayRequestScope = {
      client: { connect: { role: "node", scopes: [] } } as unknown as PluginRuntimeGatewayRequestScope["client"],
      isWebchatConnect: () => false,
    };

    registerNodeProcessStream("scope-ok", {
      nodeId: "node-a",
      onOutput: () => {
        seenScopes.output.push(getPluginRuntimeGatewayRequestScope());
      },
      onRelay: () => {
        seenScopes.relay.push(getPluginRuntimeGatewayRequestScope());
      },
      onExit: () => {
        seenScopes.exit.push(getPluginRuntimeGatewayRequestScope());
      },
      onBroken: () => {
        seenScopes.broken.push(getPluginRuntimeGatewayRequestScope());
      },
    });

    await withPluginRuntimeGatewayRequestScope(nodeScope, async () => {
      await deliverNodeProcessStreamEvent("node-a", OUT, {
        streamId: "scope-ok",
        seq: 1,
        stream: "stdout",
        data: Buffer.from("hello").toString("base64"),
      });
      await deliverNodeProcessStreamEvent("node-a", RELAY, {
        streamId: "scope-ok",
        seq: 2,
        conn: 1,
        data: Buffer.from("{}").toString("base64"),
      });
      await deliverNodeProcessStreamEvent("node-a", EXIT, {
        streamId: "scope-ok",
        seq: 3,
        exitCode: 0,
        reason: "exited",
      });
    });

    registerNodeProcessStream("scope-broken", {
      nodeId: "node-a",
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {
        seenScopes.broken.push(getPluginRuntimeGatewayRequestScope());
      },
    });
    await withPluginRuntimeGatewayRequestScope(nodeScope, () =>
      deliverNodeProcessStreamEvent("node-a", OUT, {
        streamId: "scope-broken",
        seq: 2,
        stream: "stdout",
        data: Buffer.from("gap").toString("base64"),
      }),
    );

    expect(seenScopes).toEqual({
      output: [undefined],
      relay: [undefined],
      exit: [undefined],
      broken: [undefined],
    });
  });
});

describe("endAllNodeProcessStreams", () => {
  afterEach(() => {
    resetNodeProcessStreamsForTests();
  });

  it("asks every registered stream to stop at once, and a hung or failing stop does not hold the rest", async () => {
    const stopped: string[] = [];
    const hang = new Promise<void>(() => {});
    registerNodeProcessStream("s-hang", { ...listener().entry, stop: () => hang });
    registerNodeProcessStream("s-throw", {
      ...listener().entry,
      stop: async () => {
        throw new Error("kill refused");
      },
    });
    registerNodeProcessStream("s-ok", {
      ...listener("node-b").entry,
      stop: async () => {
        stopped.push("s-ok");
      },
    });
    registerNodeProcessStream("s-none", listener().entry);

    const startedAt = Date.now();
    expect(await endAllNodeProcessStreams({ budgetMs: 50 })).toBe(3);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(stopped).toEqual(["s-ok"]);
  });

  it("finds no stop for a stream that was released", async () => {
    const stop = vi.fn(async () => {});
    const release = registerNodeProcessStream("s1", { ...listener().entry, stop });
    release();
    expect(await endAllNodeProcessStreams({ budgetMs: 50 })).toBe(0);
    expect(stop).not.toHaveBeenCalled();
  });
});
