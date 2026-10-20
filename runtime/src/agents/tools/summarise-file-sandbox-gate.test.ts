import { describe, expect, it } from "vitest";
import { SANDBOX_CONVERSION_ABORTED } from "./summarise-file-sandbox-conversion.js";
import { createSandboxConversionGate, SANDBOX_CONVERSION_BUSY } from "./summarise-file-sandbox-gate.js";

function deferred() {
  let resolve!: (value: Buffer) => void;
  const promise = new Promise<Buffer>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("the sandbox conversion gate", () => {
  it("runs no more conversions across the instance than it allows at once", async () => {
    const gate = createSandboxConversionGate({ atOnce: 2 });
    const pending = [deferred(), deferred(), deferred()];
    const started: string[] = [];
    const runs = ["a", "b", "c"].map((agent, index) =>
      gate.convert({
        agentKey: agent,
        cacheKey: agent,
        convert: () => {
          started.push(agent);
          return pending[index].promise;
        },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(["a", "b"]);
    pending[0].resolve(Buffer.from("a"));
    await runs[0];
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(["a", "b", "c"]);
    pending[1].resolve(Buffer.from("b"));
    pending[2].resolve(Buffer.from("c"));
    expect((await Promise.all(runs)).map(String)).toEqual(["a", "b", "c"]);
  });

  it("keeps the Markdown for a while, and converts again once it has gone", async () => {
    let clock = 0;
    const gate = createSandboxConversionGate({ now: () => clock });
    let conversions = 0;
    const convert = async () => Buffer.from(`run ${++conversions}`);

    expect(String(await gate.convert({ agentKey: "a", cacheKey: "k", convert }))).toBe("run 1");
    expect(String(await gate.convert({ agentKey: "a", cacheKey: "k", convert }))).toBe("run 1");
    clock += 11 * 60_000;
    expect(String(await gate.convert({ agentKey: "a", cacheKey: "k", convert }))).toBe("run 2");
  });

  it("does not keep a failed conversion", async () => {
    const gate = createSandboxConversionGate();
    await expect(
      gate.convert({ agentKey: "a", cacheKey: "k", convert: async () => Promise.reject(new Error("boom")) }),
    ).rejects.toThrow("boom");

    expect(String(await gate.convert({ agentKey: "a", cacheKey: "k", convert: async () => Buffer.from("ok") }))).toBe(
      "ok",
    );
  });

  it("lets a waiting call leave the line when its run is aborted, without converting", async () => {
    const gate = createSandboxConversionGate();
    const first = deferred();
    const running = gate.convert({ agentKey: "a", cacheKey: "one", convert: () => first.promise });
    const run = new AbortController();
    let secondConverted = false;
    const waiting = gate.convert({
      agentKey: "a",
      cacheKey: "two",
      signal: run.signal,
      convert: async () => {
        secondConverted = true;
        return Buffer.from("two");
      },
    });

    run.abort();
    await expect(waiting).rejects.toThrow(SANDBOX_CONVERSION_ABORTED);
    first.resolve(Buffer.from("one"));
    await running;
    expect(secondConverted).toBe(false);
    expect(
      String(await gate.convert({ agentKey: "a", cacheKey: "three", convert: async () => Buffer.from("3") })),
    ).toBe("3");
  });

  it("refuses as busy past the queue's length for one agent", async () => {
    const gate = createSandboxConversionGate({ maxQueuedPerAgent: 1 });
    const first = deferred();
    const running = gate.convert({ agentKey: "a", cacheKey: "one", convert: () => first.promise });
    const queued = gate.convert({ agentKey: "a", cacheKey: "two", convert: async () => Buffer.from("two") });

    await expect(
      gate.convert({ agentKey: "a", cacheKey: "three", convert: async () => Buffer.from("three") }),
    ).rejects.toThrow(SANDBOX_CONVERSION_BUSY);
    // Another agent is not in that line.
    expect(String(await gate.convert({ agentKey: "b", cacheKey: "b", convert: async () => Buffer.from("b") }))).toBe(
      "b",
    );
    first.resolve(Buffer.from("one"));
    await running;
    expect(String(await queued)).toBe("two");
  });

  it("refuses as busy a call that has waited too long, without converting", async () => {
    const gate = createSandboxConversionGate({ maxWaitMs: 30 });
    const first = deferred();
    const running = gate.convert({ agentKey: "a", cacheKey: "one", convert: () => first.promise });
    let secondConverted = false;

    await expect(
      gate.convert({
        agentKey: "a",
        cacheKey: "two",
        convert: async () => {
          secondConverted = true;
          return Buffer.from("two");
        },
      }),
    ).rejects.toThrow(SANDBOX_CONVERSION_BUSY);
    first.resolve(Buffer.from("one"));
    await running;
    expect(secondConverted).toBe(false);
  });

  it("hands a freed slot to the call that waited, not to one that arrives as it frees", async () => {
    const gate = createSandboxConversionGate({ atOnce: 1 });
    const first = deferred();
    let running = 0;
    let mostAtOnce = 0;
    const tracked = (value: string, wait?: Promise<Buffer>) => async () => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      const result = wait ? await wait : Buffer.from(value);
      running -= 1;
      return result;
    };
    const a = gate.convert({ agentKey: "a", cacheKey: "a", convert: tracked("a", first.promise) });
    const b = gate.convert({ agentKey: "b", cacheKey: "b", convert: tracked("b") });

    first.resolve(Buffer.from("a"));
    await a;
    const c = gate.convert({ agentKey: "c", cacheKey: "c", convert: tracked("c") });
    await Promise.all([b, c]);

    expect(mostAtOnce).toBe(1);
  });
});
