/**
 * The routing tool writes a harness rule's limit option (`onLimit`) and keeps it when the rule's chain is rewritten
 * later: an agent that changes the model of `harness:claude` must not silently reset what the operator chose to
 * happen at a limit. The loopback gateway is faked, as in routing.need.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ table: {} as Record<string, unknown> }));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "routing.get") {
          return { table: structuredClone(store.table) };
        }
        if (method === "routing.set") {
          store.table = structuredClone(params.table as Record<string, unknown>);
          return { diagnostics: [] };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

const { createRoutingTool } = await import("./routing.js");

function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (
    createRoutingTool({ sessionKey: "agent:main:chat-1" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
  )("call", params);
}

const HARNESS = [{ provider: "scope", value: "harness:claude" }];

beforeEach(() => {
  store.table = {};
});

describe("a harness rule's limit option, through the routing tool", () => {
  it("writes the option with the rule", async () => {
    await run({
      action: "set_rule",
      ruleId: "harness-claude",
      when: HARNESS,
      models: ["<provider>/<model>"],
      onLimit: "wait",
    });
    expect(store.table).toEqual({
      rules: [{ id: "harness-claude", when: HARNESS, use: { models: ["<provider>/<model>"] }, onLimit: "wait" }],
    });
  });

  it("keeps the option when the rule is written again without one, and changes it when told", async () => {
    await run({
      action: "set_rule",
      ruleId: "harness-claude",
      when: HARNESS,
      models: ["<provider>/<model>"],
      onLimit: "wait",
    });
    await run({ action: "set_rule", ruleId: "harness-claude", when: HARNESS, models: ["<provider>/<other>"] });
    expect((store.table.rules as Array<{ onLimit?: string }>)[0]?.onLimit).toBe("wait");
    await run({
      action: "set_rule",
      ruleId: "harness-claude",
      when: HARNESS,
      models: ["<provider>/<other>"],
      onLimit: "fallover",
    });
    expect((store.table.rules as Array<{ onLimit?: string }>)[0]?.onLimit).toBe("fallover");
  });

  it("writes nothing it does not know: a rule with no option stays without one", async () => {
    await run({
      action: "set_rule",
      ruleId: "harness-claude",
      when: HARNESS,
      models: ["<provider>/<model>"],
      onLimit: "retry",
    });
    expect(store.table).toEqual({
      rules: [{ id: "harness-claude", when: HARNESS, use: { models: ["<provider>/<model>"] } }],
    });
  });
});
