import { beforeEach, describe, expect, it, vi } from "vitest";

type RoutingTable = {
  rules?: Array<Record<string, unknown>>;
  default?: { models: string[] };
};

let table: RoutingTable;
let unavailable: Array<{ modelKey: string; reason: string }>;
let diagnostics: Array<Record<string, unknown>>;
let setError: Error | null;

vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "routing.get") return { table, unavailable, diagnostics };
        if (method === "routing.set") {
          if (setError) throw setError;
          table = params.table as RoutingTable;
          return { ok: true, diagnostics };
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

vi.mock("easy/plugin-sdk/easy-model-tool-support", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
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
    diagnostics = [
      {
        severity: "warning",
        code: "shadowed_rule",
        message: "A later rule is shadowed.",
        ruleId: "later",
        ruleIndex: 1,
      },
    ];
    setError = null;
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

  it("preserves gateway diagnostics on reads and successful writes", async () => {
    const read = await run({ action: "get" });
    const write = await run({
      action: "set_agent",
      agentId: "legal",
      models: ["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"],
    });

    expect(read.diagnostics).toEqual(diagnostics);
    expect(write.diagnostics).toEqual(diagnostics);
  });

  it("preserves semantic diagnostics when the gateway rejects a write", async () => {
    setError = Object.assign(new Error("routing table has semantic errors"), {
      details: {
        diagnostics: [
          {
            severity: "error",
            code: "impossible_predicate_value",
            message: "Use scope=coding.",
            ruleId: "compile",
          },
        ],
      },
    });

    const result = await run({
      action: "set_agent",
      agentId: "legal",
      models: ["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"],
    });

    expect(result.status).toBe("error");
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "impossible_predicate_value", ruleId: "compile" }),
      ]),
    );
  });
});
