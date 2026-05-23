// REFERENCE scenarios.test.mjs (v5) — for sub-flow-compose-child.
//
// A direct-callable flow has no primitives/asks, so its scenarios drive
// main() directly with a mock rt and assert on the structured result it
// hands back via rt.result. (flow_build runs this before smoke.)

process.env.FLOWDOWN_TEST_MODE = "1";
import assert from "node:assert/strict";
import { main } from "./artifact.mjs";

// Minimal mock rt: a direct-callable flow only needs reason, input, log, result.
function rtFor(reason, input) {
  return {
    reason,
    input,
    __result: null,
    async log() {},
    async result(data) { this.__result = data; return data; },
  };
}

async function run(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (e) { console.error(`not ok - ${name}`); console.error(e); process.exitCode = 1; }
}

// 1. Happy direct call: valid input -> structured quote result.
await run("direct call computes a quote", async () => {
  const rt = rtFor("direct", { weightKg: 5, distanceKm: 200, priority: "standard" });
  await main(rt);
  assert.equal(rt.__result.ok, true);
  assert.match(rt.__result.quoteId, /^QUOTE-/);
  assert.equal(typeof rt.__result.costMinor, "number");
  assert.equal(rt.__result.currency, "GBP");
  assert.equal(rt.__result.etaDays, 5);
});

// 2. Express priority changes the cost + ETA (deterministic).
await run("express priority is costlier and faster", async () => {
  const std = rtFor("direct", { weightKg: 5, distanceKm: 200, priority: "standard" });
  const exp = rtFor("direct", { weightKg: 5, distanceKm: 200, priority: "express" });
  await main(std); await main(exp);
  assert.ok(exp.__result.costMinor > std.__result.costMinor);
  assert.ok(exp.__result.etaDays < std.__result.etaDays);
});

// 3. Schema-invalid input -> INVALID_INPUT (missing required field).
await run("schema-invalid input is rejected", async () => {
  const rt = rtFor("direct", { weightKg: 5 }); // missing distanceKm
  await main(rt);
  assert.equal(rt.__result.ok, false);
  assert.equal(rt.__result.code, "INVALID_INPUT");
});

// 4. Domain-invalid input (non-positive) -> INVALID_INPUT.
await run("non-positive values are rejected", async () => {
  const rt = rtFor("direct", { weightKg: -1, distanceKm: 200 });
  await main(rt);
  assert.equal(rt.__result.ok, false);
  assert.equal(rt.__result.code, "INVALID_INPUT");
});

// 5. Wrong reason (this flow is direct-callable only) -> UNSUPPORTED_REASON.
await run("non-direct reason is refused", async () => {
  const rt = rtFor("trigger", {});
  await main(rt);
  assert.equal(rt.__result.ok, false);
  assert.equal(rt.__result.code, "UNSUPPORTED_REASON");
});

if (process.exitCode === 1) console.error("\nSCENARIOS: FAILED");
else console.log("\nSCENARIOS: all passed");
