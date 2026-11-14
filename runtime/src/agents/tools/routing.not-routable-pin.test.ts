/**
 * The routing tool is a pin by another door (routable model lists plan, phase 3,
 * decision 3): an agent that writes its own chat's route, an agent's route or a
 * rule whose first model is one the operator keeps out of automatic use asks the
 * operator first. The loopback gateway is faked; the routing store is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const writes = vi.hoisted(() => [] as Array<{ method: string; params: Record<string, unknown> }>);

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "routing.get") {
          return { table: {} };
        }
        if (method === "routing.set" || method === "routing.session.set") {
          writes.push({ method, params });
          return { diagnostics: [] };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

const { createRoutingTool } = await import("./routing.js");
const {
  closeRoutingStore,
  grantModelPin,
  setAgentsMayAskOutsideRouting,
  setModelNotRoutable,
  setRoutingDbPathForTests,
} = await import("../routing/store.js");

type ToolResult = Record<string, unknown>;

function run(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createRoutingTool({ sessionKey: "agent:main:chat-1" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<ToolResult>
  )("call", params);
}

const KEPT = "openai/gpt-6";

beforeEach(() => {
  setRoutingDbPathForTests(":memory:");
  setModelNotRoutable(KEPT, true);
  // The operator lets agents ask for models outside routing (canon/agent-model-choice.ts).
  setAgentsMayAskOutsideRouting(true);
  writes.length = 0;
});
afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
});

describe("an agent routing a chat, an agent or a rule at a model kept out of automatic use", () => {
  it("is refused for its own chat's route, and told the way to ask", async () => {
    const result = await run({ action: "set_chat", models: ["anthropic/opus", KEPT] });
    expect(result).toMatchObject({ status: "error", error: "model_not_routable" });
    expect(String(result.message)).toContain("ask_pin");
    expect(writes).toEqual([]);
  });

  it("is refused as the first model of an agent's route or a rule", async () => {
    expect(await run({ action: "set_agent", agentId: "helper", models: [KEPT, "anthropic/opus"] })).toMatchObject({
      error: "model_not_routable",
    });
    expect(
      await run({ action: "set_rule", ruleId: "r", when: [{ provider: "surface", value: "voice" }], models: [KEPT] }),
    ).toMatchObject({ error: "model_not_routable" });
    expect(writes).toEqual([]);
  });

  it("is written once the operator has said yes, and the yes is spent", async () => {
    grantModelPin(KEPT, Date.now() + 60_000);
    expect(await run({ action: "set_chat", models: [KEPT] })).toMatchObject({ status: "ok" });
    expect(writes).toHaveLength(1);
    expect(await run({ action: "set_chat", models: [KEPT] })).toMatchObject({ error: "model_not_routable" });
  });

  it("leaves a route of models that are not kept out alone", async () => {
    expect(await run({ action: "set_chat", models: ["anthropic/opus"] })).toMatchObject({ status: "ok" });
    expect(await run({ action: "set_default", models: ["anthropic/opus"] })).toMatchObject({ status: "ok" });
  });
});
