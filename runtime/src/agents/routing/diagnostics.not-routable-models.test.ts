import { describe, expect, it } from "vitest";
import { diagnoseRoutingTable, newRoutingDiagnosticErrors } from "./diagnostics.js";

// The chain editor's refusal, at the write gate: a fallback is an automatic
// choice, so a chain does not take a model the operator keeps out of automatic
// use; the first model of a rule is a choice on purpose.

const kept = new Set(["openai/gpt-6"]);
const codes = (diagnostics: ReturnType<typeof diagnoseRoutingTable>) =>
  diagnostics.filter((d) => d.code === "model_not_routable_in_chain");

describe("a routing table that lists a model kept out of automatic use", () => {
  it("refuses it anywhere in the default chain", () => {
    for (const models of [
      ["openai/gpt-6", "anthropic/opus"],
      ["anthropic/opus", "openai/gpt-6"],
    ]) {
      const found = codes(diagnoseRoutingTable({ default: { models } }, kept));
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ severity: "error", message: expect.stringContaining("openai/gpt-6") });
    }
  });

  it("refuses it as a rule's fallback, and allows it as the rule's first model", () => {
    const rule = (models: string[]) => ({
      rules: [{ id: "r1", when: [{ provider: "agent", value: "nova" }], use: { models } }],
    });
    expect(codes(diagnoseRoutingTable(rule(["anthropic/opus", "openai/gpt-6"]), kept))).toHaveLength(1);
    expect(codes(diagnoseRoutingTable(rule(["openai/gpt-6", "anthropic/opus"]), kept))).toHaveLength(0);
  });

  it("refuses it among the models an Auto pick may choose, first row included", () => {
    const table = { default: { auto: true as const, models: ["openai/gpt-6[high]"] } };
    expect(codes(diagnoseRoutingTable(table, kept))).toHaveLength(1);
  });

  it("reads a named list through the rule or default that uses it", () => {
    const table = {
      lists: { main: { models: ["anthropic/opus", "openai/gpt-6"] } },
      default: { list: "main" },
    };
    expect(codes(diagnoseRoutingTable(table, kept))).toHaveLength(1);
  });

  // Review of lane W, finding 1: a named list is a routing profile a harness agent may run on with no rule naming it,
  // and its later models are fallbacks it moves to by itself; its first is a choice on purpose. Said once, either way.
  it("refuses it as a routing profile's later model, allows it first, and says it once for a list a rule uses", () => {
    const profile = (models: string[]) => ({ lists: { coding: { models, label: "Coding" } } });
    const later = codes(diagnoseRoutingTable(profile(["anthropic/opus", "openai/gpt-6"]), kept));
    expect(later).toHaveLength(1);
    expect(later[0]?.message).toContain('Routing profile "Coding"');
    expect(codes(diagnoseRoutingTable(profile(["openai/gpt-6", "anthropic/opus"]), kept))).toHaveLength(0);
    const used = {
      ...profile(["anthropic/opus", "openai/gpt-6"]),
      rules: [{ id: "r1", when: [{ provider: "agent", value: "nova" }], use: { list: "coding" } }],
    };
    expect(codes(diagnoseRoutingTable(used, kept))).toHaveLength(1);
  });

  it("finds nothing when the list is empty", () => {
    expect(codes(diagnoseRoutingTable({ default: { models: ["openai/gpt-6"] } }))).toHaveLength(0);
  });

  it("refuses only what a write introduces: a chain that already holds one can still be repaired", () => {
    const both = new Set(["openai/gpt-6", "xai/grok-5"]);
    const before = diagnoseRoutingTable({ default: { models: ["anthropic/opus", "openai/gpt-6"] } }, both);
    expect(codes(before)).toHaveLength(1);
    // An unrelated edit that leaves it there is not refused.
    const unrelated = diagnoseRoutingTable(
      { default: { models: ["anthropic/opus", "openai/gpt-6", "google/gemini-4"] } },
      both,
    );
    expect(newRoutingDiagnosticErrors(unrelated, before)).toEqual([]);
    // Adding a second one is.
    const worse = diagnoseRoutingTable({ default: { models: ["anthropic/opus", "openai/gpt-6", "xai/grok-5"] } }, both);
    expect(newRoutingDiagnosticErrors(worse, before)).toHaveLength(1);
    // Taking it out is.
    const repaired = diagnoseRoutingTable({ default: { models: ["anthropic/opus"] } }, both);
    expect(newRoutingDiagnosticErrors(repaired, before)).toEqual([]);
  });
});
