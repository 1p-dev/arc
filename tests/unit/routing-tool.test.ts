import { beforeEach, describe, expect, it, vi } from "vitest";

type RoutingTable = {
  rules?: Array<Record<string, unknown>>;
  default?: { models: string[] };
};

let table: RoutingTable;
let unavailable: Array<{ modelKey: string; reason: string }>;

vi.mock("../../plugin/src/gateway-loopback.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "routing.get") return { table, unavailable };
        if (method === "routing.set") {
          table = params.table as RoutingTable;
          return { ok: true };
        }
        if (method === "models.list") {
          return {
            models: [
              {
                id: "claude-fable-5",
                provider: "anthropic",
                capabilities: { agentic: "native" },
              },
              {
                id: "gpt-5.6-terra",
                provider: "openai-codex",
                capabilities: { agentic: "native" },
              },
            ],
          };
        }
        return {};
      },
    }),
}));

vi.mock("../../plugin/src/tools/model-billing.js", () => ({
  isSubscriptionServed: () => true,
}));

import { createRoutingTool } from "../../plugin/src/tools/routing.js";

const run = (params: Record<string, unknown>) =>
  createRoutingTool().execute("routing-test", params) as Promise<Record<string, unknown>>;

describe("routing tool failover warnings", () => {
  beforeEach(() => {
    table = {
      default: {
        models: ["openai-codex/gpt-5.6-terra", "anthropic/claude-opus-4-8"],
      },
    };
    unavailable = [
      {
        modelKey: "openai-codex/gpt-5.6-terra",
        reason: "operator_ignored",
      },
    ];
  });

  it("warns that a one-model agent route has no appended fallback chain", async () => {
    const result = await run({
      action: "set_agent",
      agentId: "legal",
      models: ["anthropic/claude-fable-5"],
    });

    expect(result.status).toBe("ok");
    expect(result.warning).toContain("no automatic model failover");
    expect(result.warning).toContain("No other model chain is appended");
  });

  it("does not show the chain-shape warning when a fallback is present", async () => {
    const result = await run({
      action: "set_agent",
      agentId: "legal",
      models: ["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"],
    });

    expect(result.status).toBe("ok");
    expect(result.warning).toBeUndefined();
  });

  it("reports models skipped by automatic routing", async () => {
    const result = await run({ action: "get" });

    expect(result.unavailableModels).toEqual(unavailable);
  });
});
