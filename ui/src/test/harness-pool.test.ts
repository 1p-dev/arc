import { describe, expect, it } from "vitest";
import { harnessesInTable, harnessRuleId, harnessScope, inlineChain, withHarnessRule } from "@/gateway/harnessPool";
import type { RoutingRule, RoutingTable } from "@/gateway/routing";

/**
 * The rule Admin > Harnesses writes. It is an ordinary routing rule for scope `harness:<name>`, and the page changes it
 * through the routing write like Advanced Routing does, so what the page does not touch has to survive: the runtime's
 * `withAgentRule`-style rebuild drops `onLimit`, which is exactly what the page exists to set.
 */

const claudeRule = (patch: Partial<RoutingRule> = {}): RoutingRule => ({
  id: "harness-claude",
  enabled: true,
  when: [{ provider: "scope", value: "harness:claude" }],
  use: { models: ["anthropic/claude-opus-5-5[high]", "anthropic/claude-sonnet-5"] },
  ...patch,
});

describe("withHarnessRule", () => {
  it("sets the option at a limit and keeps everything else of the rule, and every other rule where it was", () => {
    const other: RoutingRule = { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: ["openai/gpt-5"] } };
    const table: RoutingTable = {
      default: { models: ["openai/gpt-5"] },
      rules: [other, claudeRule({ enabled: false, role: "coding" })],
    };
    const next = withHarnessRule(table, "claude", "harness-claude", { onLimit: "wait" });
    expect(next.rules).toEqual([other, claudeRule({ enabled: false, role: "coding", onLimit: "wait" })]);
    expect(next.default).toEqual(table.default);
    // A new table: the one read from the runtime is not mutated.
    expect(table.rules?.[1].onLimit).toBeUndefined();
  });

  it("changing the model keeps a limit option set earlier", () => {
    const table: RoutingTable = { rules: [claudeRule({ onLimit: "wait" })] };
    const next = withHarnessRule(table, "claude", "harness-claude", { models: ["anthropic/claude-opus-5-5"] });
    expect(next.rules?.[0]).toMatchObject({ onLimit: "wait", use: { models: ["anthropic/claude-opus-5-5"] } });
  });

  it("finds the rule by the id the runtime gave, not by the id it would have made", () => {
    const table: RoutingTable = { rules: [claudeRule({ id: "my-claude-rule" })] };
    const next = withHarnessRule(table, "claude", "my-claude-rule", { onLimit: "fallover" });
    expect(next.rules).toHaveLength(1);
    expect(next.rules?.[0]).toMatchObject({ id: "my-claude-rule", onLimit: "fallover" });
  });

  it("adds a new rule under a free id when the usual one is a rule that is switched off, and leaves that one as it is", () => {
    // The pool reads only enabled rules, so `harnesses.pool.get` says there is none: the page must not write into it.
    const off = claudeRule({ enabled: false });
    const next = withHarnessRule({ rules: [off] }, "claude", undefined, { models: ["anthropic/claude-opus-5-5"], onLimit: "wait" });
    expect(next.rules?.[0]).toEqual(off);
    expect(next.rules?.[1]).toMatchObject({ id: "harness-claude-2", enabled: true, onLimit: "wait" });
    const again = withHarnessRule(next, "claude", undefined, { models: ["anthropic/claude-opus-5-5"] });
    expect(again.rules?.[2].id).toBe("harness-claude-3");
  });

  it("adds a rule for the harness's scope after the others when there is none", () => {
    const other: RoutingRule = { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: ["openai/gpt-5"] } };
    const next = withHarnessRule({ rules: [other] }, "codex", undefined, { models: ["openai-codex/gpt-5-codex"], onLimit: "wait" });
    expect(next.rules).toEqual([
      other,
      {
        id: harnessRuleId("codex"),
        enabled: true,
        when: [{ provider: "scope", value: harnessScope("codex") }],
        use: { models: ["openai-codex/gpt-5-codex"] },
        onLimit: "wait",
      },
    ]);
  });
});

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
    // A name the runtime would refuse is no tab: its link would open another harness.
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
    // An Auto pick has models too, but a chain written back would turn it into a fixed one.
    expect(inlineChain(claudeRule({ use: { auto: true, models: ["anthropic/claude-opus-5-5"] } }))).toBeNull();
  });
});
