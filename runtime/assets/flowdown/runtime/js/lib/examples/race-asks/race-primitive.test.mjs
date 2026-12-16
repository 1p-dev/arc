import assert from "node:assert/strict";
import { fireRaceAndSuspend, __test as raceTest } from "../../race.mjs";

const previousTestMode = process.env.FLOWDOWN_TEST_MODE;
process.env.FLOWDOWN_TEST_MODE = "1";
raceTest.reset();

try {
  const writes = [];
  await fireRaceAndSuspend(
    {
      state: {
        async set(entry) {
          writes.push(entry);
        },
      },
      async awaitMatch(entry) {
        writes.push(entry);
      },
    },
    {
      ref: "RISK-1",
      step: "approval",
      schema: { type: "object" },
      human: { target: { kind: "operator" }, goal: "Review it", timeoutMs: 1_000 },
      agent: {
        agentId: "reviewer",
        conversationId: "risk-review",
        prompt: "Assess it",
        timeoutMs: 1_000,
      },
    },
  );

  const human = raceTest.observe({ kind: "fire", racer: "human" })[0];
  const agent = raceTest.observe({ kind: "fire", racer: "agent" })[0];
  assert.equal(human.ownerStep, "approval");
  assert.equal(human.smokeKey, "ask_human:step=approval");
  assert.equal(agent.ownerStep, "approval");
  assert.equal(agent.conversationId, "risk-review");
  assert.equal(agent.smokeKey, "call_agent:conversation=risk-review:step=approval");
  assert.equal(writes.length, 2);
  console.log("race primitive parameterisation: passed");
} finally {
  if (previousTestMode === undefined) delete process.env.FLOWDOWN_TEST_MODE;
  else process.env.FLOWDOWN_TEST_MODE = previousTestMode;
}
