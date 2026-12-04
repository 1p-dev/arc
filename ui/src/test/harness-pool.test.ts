import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import {
  harnessesInTable,
  inlineChain,
  setHarnessDefaultMachine,
  setHarnessPoolBinding,
  setHarnessSetting,
} from "@/gateway/harnessPool";
import type { RoutingRule, RoutingTable } from "@/gateway/routing";

const claudeRule = (patch: Partial<RoutingRule> = {}): RoutingRule => ({
  id: "harness-claude",
  enabled: true,
  when: [{ provider: "scope", value: "harness:claude" }],
  use: { models: ["anthropic/claude-opus-5-5[high]", "anthropic/claude-sonnet-5"] },
  ...patch,
});

function gateway(answer: unknown) {
  const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => answer);
  return { client: { request } as unknown as GatewayClient, request };
}

describe("harnessesInTable", () => {
  it("names the harnesses the table has a scope rule for, in order, once each", () => {
    const table: RoutingTable = {
      rules: [
        claudeRule(),
        { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: ["x/y"] } },
        { id: "scope-search", when: [{ provider: "scope", value: "search-ranking" }], use: { models: ["x/y"] } },
        { id: "harness-gemini", when: [{ provider: "scope", op: "in", value: ["harness:gemini", "harness:claude"] }], use: { models: ["x/y"] } },
        { id: "harness-regex", when: [{ provider: "scope", op: "matches", value: "harness:.*" }], use: { models: ["x/y"] } },
      ],
    };
    expect(harnessesInTable(table)).toEqual(["claude", "gemini"]);
    expect(
      harnessesInTable({ rules: [{ id: "x", when: [{ provider: "scope", value: ["harness:My Tool", "harness:Upper", "harness:ok_2"] }], use: { models: ["x/y"] } }] }),
    ).toEqual(["ok_2"]);
    expect(harnessesInTable(undefined)).toEqual([]);
  });
});

describe("inlineChain", () => {
  it("is the models a rule names, empty with no rule, and null for a rule the page does not edit", () => {
    expect(inlineChain(claudeRule())).toEqual(["anthropic/claude-opus-5-5[high]", "anthropic/claude-sonnet-5"]);
    expect(inlineChain(null)).toEqual([]);
    expect(inlineChain(claudeRule({ use: { list: "main" } }))).toBeNull();
    expect(inlineChain(claudeRule({ use: { role: "coding" } }))).toBeNull();
    expect(inlineChain(claudeRule({ use: { auto: true, models: ["anthropic/claude-opus-5-5"] } }))).toBeNull();
  });
});

describe("two-mode harness settings writes", () => {
  it("binds an endpoint-routed harness to a pool and/or routing profile via harnesses.settings.set", async () => {
    const { client, request } = gateway({ ok: true, payload: { ok: true } });
    await setHarnessPoolBinding(client, "claude", { poolId: "studio" });
    expect(request).toHaveBeenCalledWith("harnesses.settings.set", { harness: "claude", poolId: "studio" });

    await setHarnessPoolBinding(client, "codex", { routingProfile: "gpt-coding" });
    expect(request).toHaveBeenLastCalledWith("harnesses.settings.set", { harness: "codex", routingProfile: "gpt-coding" });
  });

  it("sets defaultMachineId for a machine-signed-in harness via harnesses.settings.set", async () => {
    const { client, request } = gateway({ ok: true, payload: { ok: true } });
    await setHarnessDefaultMachine(client, "antigravity", "node-host.example.com");
    expect(request).toHaveBeenCalledWith("harnesses.settings.set", {
      harness: "antigravity",
      defaultMachineId: "node-host.example.com",
    });
  });

  it("preserves reporting/connectors writes and throws gateway error messages", async () => {
    const { client, request } = gateway({ ok: true, payload: { ok: true } });
    await setHarnessSetting(client, "claude", "reporting", "off");
    expect(request).toHaveBeenCalledWith("harnesses.settings.set", { harness: "claude", setting: "reporting", value: "off" });

    const failing = gateway({ ok: false, error: { message: "unknown pool" } });
    await expect(setHarnessPoolBinding(failing.client, "claude", { poolId: "missing" })).rejects.toThrow("unknown pool");
  });
});
