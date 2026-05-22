// Tests for pipeline.mjs.
// Run: node --test flowdown/runtime/js/lib/__tests__/pipeline.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

const { Pipeline } = await import("../pipeline.mjs");

const logRt = () => ({ async log() {} });

test("Pipeline runs every item through every step in order", async () => {
  const p = new Pipeline(logRt(), {
    steps: [
      { name: "double", run: (x) => x * 2 },
      { name: "inc", run: (x) => x + 1 },
    ],
  });
  const summary = await p.run([1, 2, 3]);
  assert.equal(summary.total, 3);
  assert.equal(summary.ok, 3);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.results, [3, 5, 7]); // (x*2)+1
});

test("Pipeline continues on error by default and records it", async () => {
  const p = new Pipeline(logRt(), {
    steps: [
      { name: "checkEven", run: (x) => { if (x % 2 !== 0) throw new Error("odd"); return x; } },
      { name: "halve", run: (x) => x / 2 },
    ],
  });
  const summary = await p.run([2, 3, 4]);
  assert.equal(summary.ok, 2);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.results, [1, 2]); // 2 and 4 survive; 3 fails
  assert.equal(summary.errors[0].step, "checkEven");
  assert.equal(summary.errors[0].index, 1);
});

test("Pipeline throws on first error when continueOnError is false", async () => {
  const p = new Pipeline(logRt(), {
    continueOnError: false,
    steps: [{ name: "boom", run: () => { throw new Error("kaboom"); } }],
  });
  await assert.rejects(() => p.run([1]), /kaboom/);
});

test("Pipeline passes ctx with index and step name", async () => {
  const seen = [];
  const p = new Pipeline(logRt(), {
    steps: [{ name: "spy", run: (x, ctx) => { seen.push({ x, index: ctx.index, step: ctx.step }); return x; } }],
  });
  await p.run(["a", "b"]);
  assert.deepEqual(seen, [
    { x: "a", index: 0, step: "spy" },
    { x: "b", index: 1, step: "spy" },
  ]);
});

test("Pipeline supports async steps", async () => {
  const p = new Pipeline(logRt(), {
    steps: [{ name: "delay", run: async (x) => { await new Promise((r) => setTimeout(r, 1)); return x + "!"; } }],
  });
  const summary = await p.run(["hi"]);
  assert.deepEqual(summary.results, ["hi!"]);
});

test("Pipeline constructor validation", () => {
  assert.throws(() => new Pipeline(logRt(), { steps: [] }), /non-empty steps/);
  assert.throws(() => new Pipeline(logRt(), { steps: [{ name: "x" }] }), /run function/);
});

test("Pipeline.run validates items is an array", async () => {
  const p = new Pipeline(logRt(), { steps: [{ name: "id", run: (x) => x }] });
  await assert.rejects(() => p.run("not an array"), /needs an array/);
});
