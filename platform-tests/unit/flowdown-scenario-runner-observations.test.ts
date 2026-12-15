/**
 * ScenarioRunner's assertions see each recorded observation exactly once.
 *
 * HumanConversation and AgentConversation write to one shared observation
 * store, and either class's `__test.observe()` returns all of it. The runner
 * concatenated the two unfiltered reads, so every observation reached a
 * scenario's assertions twice and any count over the log was doubled (found by
 * the 2026-10-16 shakedown on mai).
 *
 * The runner's own suite (`flowdown/runtime/js/lib/__tests__`) runs under
 * `node --test`, which no lane runs; this file keeps the guard in tests-unit.
 */
import { describe, expect, it } from "vitest";

process.env.FLOWDOWN_TEST_MODE = "1";

const { ScenarioRunner } = await import("../../runtime/assets/flowdown/runtime/js/lib/scenario-runner.mjs");
const { AgentConversation, HumanConversation } = await import("../../runtime/assets/flowdown/runtime/js/lib/conversation.mjs");

type Observation = { conversationKind: string; kind: string };
type Assertions = {
  observed: (predicate: (log: Observation[]) => boolean, describe?: string) => Assertions;
  sent: (conversationId: string, matcher: string) => Assertions;
  usedLlmRouter: (conversationId: string) => Assertions;
};
type Feeds = {
  feedAgent: (id: string, step: string, reply: unknown) => unknown;
  feedHuman: (id: string, step: string, reply: unknown) => unknown;
};

async function routeConfirmAndSend(rt: unknown) {
  const router = new AgentConversation(rt, { id: "router", agentId: "main" });
  const route = await router.ask("route", "What action?", { type: "object" });
  const op = new HumanConversation(rt, { id: "operator", target: { kind: "operator" } });
  await op.ask("confirm", "Confirm?", { type: "object" });
  await op.send("Booked.");
  return { routeKind: route.kind };
}

describe("ScenarioRunner observation log", () => {
  it("lists each observation once, in the order it was recorded", async () => {
    let seen: string[] = [];
    const runner = new ScenarioRunner({ main: routeConfirmAndSend });
    runner.scenario("one route, one confirmation, one send", (t: Feeds) => {
      t.feedAgent("router", "route", { kind: "book" });
      t.feedHuman("operator", "confirm", { outcome: "confirmed" });
      return {
        trigger: { channel: "email", senderId: "ops@example.com", text: "book it" },
        expect: (x: Assertions) => {
          x.observed((log) => {
            seen = log.map((o) => `${o.conversationKind}:${o.kind}`);
            return true;
          });
          x.observed((log) => log.filter((o) => o.kind === "send").length === 1, "exactly one send");
          x.usedLlmRouter("router");
          x.sent("operator", "Booked.");
        },
      };
    });

    const result = await runner.run();
    process.exitCode = 0;

    expect(result.failures ?? []).toEqual([]);
    expect(seen).toEqual(["agent:callAgent", "agent:agentReply", "human:ask", "human:reply", "human:send"]);
  });
});
