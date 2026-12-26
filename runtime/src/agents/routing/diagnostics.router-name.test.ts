import { describe, expect, it } from "vitest";
import type { ModelRoutingConfig, RoutingPredicate } from "../../config/types.model-routing.js";
import { diagnoseRoutingTable } from "./diagnostics.js";

/** The refusals for a table where `gate` is a router that answers through its accounts only. */
const refused = (table: ModelRoutingConfig) =>
  diagnoseRoutingTable(table, new Set(), (provider) => provider === "gate")
    .filter((diagnostic) => diagnostic.code === "router_name_in_chain")
    .map((diagnostic) => diagnostic.message.split(",")[0]);

const rule = (
  use: NonNullable<ModelRoutingConfig["default"]>,
  when: RoutingPredicate = { provider: "agent", value: "nova" },
): ModelRoutingConfig => ({ rules: [{ id: "r1", when: [when], use }] });

describe("a routing table that names a model on a router's own name", () => {
  it("refuses it anywhere in the default, whatever the entry carries, and says it once", () => {
    expect(refused({ default: { models: ["maker/one", "gate/one[high]", "gate/one"] } })).toEqual([
      "Default route lists gate/one",
    ]);
    expect(refused({ default: { auto: true, models: ["gate/one"] } })).toEqual(["Default route lists gate/one"]);
  });

  it("refuses it in a rule, its first model included, and in a list the rule uses", () => {
    expect(refused(rule({ models: ["gate/one", "maker/one"] }))).toEqual(['Rule "r1" lists gate/one']);
    expect(refused({ lists: { main: { models: ["gate/one"] } }, ...rule({ list: "main" }) })).toEqual([
      'Rule "r1" lists gate/one',
    ]);
  });

  it("leaves a coding harness's rule and a list nothing uses alone", () => {
    for (const when of [
      { provider: "scope", value: "harness:claude" },
      { provider: "scope", op: "in", value: ["coding", "harness:codex"] },
      { provider: "scope", op: "matches", value: "^harness:" },
    ] satisfies RoutingPredicate[]) {
      expect(refused(rule({ models: ["gate/one"] }, when))).toEqual([]);
    }
    expect(refused(rule({ models: ["gate/one"] }, { provider: "scope", value: "coding" }))).toHaveLength(1);
    expect(refused({ lists: { coding: { models: ["gate/one"] } } })).toEqual([]);
  });

  it("leaves a rule's entry that names a coding harness alone, and the plain one a harness agent starts on with it", () => {
    expect(refused(rule({ models: ["gate/one[harness=claude]"] }))).toEqual([]);
    expect(refused(rule({ models: ["gate/one", "maker/one[high,harness=claude]"] }))).toEqual([]);
  });

  it("refuses an entry written for Arc itself, and any in the default, which no harness starts on", () => {
    expect(refused(rule({ models: ["gate/one[harness=arc]"] }))).toEqual(['Rule "r1" lists gate/one']);
    expect(refused(rule({ models: ["gate/one[harness=arc]", "maker/one[harness=claude]"] }))).toHaveLength(1);
    expect(refused({ default: { models: ["gate/one[harness=claude]"] } })).toEqual(["Default route lists gate/one"]);
  });

  it("finds nothing in other providers' models, a bare name or a table with no such router", () => {
    expect(refused({ default: { models: ["maker/gate", "gate"] } })).toEqual([]);
    expect(diagnoseRoutingTable({ default: { models: ["gate/one"] } })).toEqual([]);
  });
});
