import { describe, expect, it } from "vitest";
import { createSandboxConversionGate } from "./summarise-file-sandbox-gate.js";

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
});
