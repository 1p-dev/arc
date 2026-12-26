import { describe, expect, it } from "vitest";
import type { ModelRoutingConfig, RoutingRule } from "../../config/types.model-routing.js";
import { entriesRunNow, settleAgentNamedEntries } from "./agent-named-entries.js";
import { readRoutingProfile } from "./profiles.js";

const KEPT = "anthropic/claude-opus-5-5@anthropic:kept";
const FREE = "anthropic/claude-opus-5-5@anthropic:on";
const refusal = (account: string) => (account === "anthropic:kept" ? "only a person picks it" : undefined);
const settle = (before: ModelRoutingConfig, after: ModelRoutingConfig, byOperator = false) =>
  settleAgentNamedEntries({ before, after, byOperator, refusal });
const rule = (over: Partial<RoutingRule> = {}): RoutingRule => ({
  id: "r1",
  when: [{ provider: "agent", value: "robin" }],
  use: { models: [KEPT] },
  ...over,
});

describe("the entries of the routing table that name an account", () => {
  it("are the operator's to write for an account only a person picks, and leave no record", () => {
    expect(settle({}, { lists: { mine: { models: [KEPT] } } }, true)).toEqual({ ok: true });
  });

  it("are refused from an agent in a list, a rule and the default, a level on the entry or not", () => {
    for (const after of [
      { lists: { mine: { models: [`${KEPT}[high]`] } } },
      { rules: [rule()] },
      { default: { models: ["openai/gpt-6", KEPT] } },
    ]) {
      expect(settle({}, after)).toMatchObject({ ok: false });
    }
  });

  it("stay usable where the operator wrote them, through an agent's other changes", () => {
    const before = { lists: { mine: { models: [KEPT] } }, rules: [rule()] };
    const after = { ...before, lists: { mine: { label: "Mine", models: ["openai/gpt-6", KEPT] } } };
    expect(settle(before, after)).toEqual({ ok: true });
  });

  it("are not an agent's to put to a new use: another route on the list, or other conditions on the rule", () => {
    const lists = { mine: { models: [KEPT] } };
    expect(settle({ lists }, { lists, rules: [rule({ use: { list: "mine" } })] })).toMatchObject({
      ok: false,
    });
    const moved = rule({ when: [{ provider: "agent", value: "scout" }] });
    expect(settle({ rules: [rule()] }, { rules: [moved] })).toMatchObject({ ok: false });
  });

  it("may stay in a route an agent writes only where that route runs them now, under the same conditions", () => {
    const table = { default: { list: "mine" }, lists: { mine: { models: [KEPT] } }, rules: [rule()] };
    const byId = (when: ReturnType<typeof rule>["when"]) =>
      entriesRunNow(table, { rule: (one) => one.id === "r1", when });
    expect(entriesRunNow(table, "default")).toEqual([KEPT]);
    expect(byId(rule().when)).toEqual([KEPT]);
    expect(byId([{ value: "robin", op: "eq", provider: "agent" }])).toEqual([KEPT]);
    expect(byId([{ provider: "agent", value: "scout" }])).toEqual([]);
    const off = { rules: [rule({ enabled: false })] };
    expect(entriesRunNow(off, { rule: (one) => one.id === "r1", when: rule().when })).toEqual([]);
  });

  it("do not keep an agent from switching a rule off", () => {
    const off = { rules: [rule({ enabled: false })] };
    expect(settle({ rules: [rule()] }, off)).toEqual({ ok: true });
    // The entry is still the operator's: they switch it on again, and an agent does not.
    expect(settle(off, { rules: [rule()] }, true)).toEqual({ ok: true });
    expect(settle(off, { rules: [rule()] })).toMatchObject({ ok: false });
  });

  it("stay whose they were when a route takes its list's entries as its own", () => {
    const lists = { mine: { models: [FREE] } };
    const listed = rule({ use: { list: "mine" } });
    const inline = { lists, rules: [rule({ use: { models: [FREE] } })] };
    expect(settle({ lists, rules: [listed] }, inline)).toEqual({ ok: true });
    const agentNamed = { "list:mine": [FREE] };
    expect(settle({ lists, rules: [listed], agentNamed }, inline)).toEqual({
      ok: true,
      agentNamed: { ...agentNamed, "rule:r1": [FREE] },
    });
  });

  it("are recorded as an agent's when one wrote them, whoever saves the table next and whatever it hands in", () => {
    const lists = { mine: { models: [FREE] } };
    const agentNamed = { "list:mine": [FREE] };
    expect(settle({}, { lists })).toEqual({ ok: true, agentNamed });
    expect(settle({ lists, agentNamed }, { lists }, true)).toEqual({ ok: true, agentNamed });
    expect(settle({ lists, agentNamed }, { lists, agentNamed: {} })).toEqual({
      ok: true,
      agentNamed,
    });
    // An entry the operator wrote is never made an agent's by an agent's save.
    expect(settle({ lists }, { lists, agentNamed })).toEqual({ ok: true });
  });

  it("record agent-attached list references on a rule or default while leaving the operator list unmarked", () => {
    const lists = { op: { models: [FREE] } };
    const byAgentRule = settle({ lists }, { lists, rules: [rule({ use: { list: "op" } })] }, false);
    expect(byAgentRule).toEqual({ ok: true, agentNamed: { "rule:r1": [FREE] } });

    const byAgentDefault = settle({ lists }, { lists, default: { list: "op" } }, false);
    expect(byAgentDefault).toEqual({ ok: true, agentNamed: { default: [FREE] } });

    // An operator attaching the same list leaves both list and rule unmarked.
    const byOperatorRule = settle({ lists }, { lists, rules: [rule({ use: { list: "op" } })] }, true);
    expect(byOperatorRule).toEqual({ ok: true });

    // A built-in harness rule attached to an operator list by an agent reports the rule's agentNamed entries.
    const harnessTable: ModelRoutingConfig = {
      lists,
      rules: [{ id: "h1", when: [{ provider: "scope", value: "harness:claude" }], use: { list: "op" } }],
      agentNamed: { "rule:h1": [FREE] },
    };
    expect(readRoutingProfile("claude-code", { table: harnessTable })?.agentNamed).toEqual([FREE]);
    expect(readRoutingProfile("op", { table: harnessTable })?.agentNamed).toBeUndefined();
  });
});
