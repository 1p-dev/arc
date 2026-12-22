import { describe, expect, it } from "vitest";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { diagnoseRoutingTable, hasRoutingDiagnosticErrors } from "./diagnostics.js";

function codes(table: ModelRoutingConfig): string[] {
  return diagnoseRoutingTable(table).map((diagnostic) => diagnostic.code);
}

describe("routing table diagnostics", () => {
  it("rejects an unknown declared rule role as well as an unknown route role", () => {
    const diagnostics = diagnoseRoutingTable({
      rules: [
        {
          id: "misspelt-declared-role",
          role: "codng",
          when: [{ provider: "scope", value: "coding" }],
          use: { role: "coding" },
        },
        {
          id: "misspelt-route-role",
          when: [{ provider: "scope", value: "reasoning" }],
          use: { role: "reasonng" },
        },
      ],
    });

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "unknown_role",
          ruleId: "misspelt-declared-role",
          ruleIndex: 0,
          message: expect.stringContaining('"codng"'),
        }),
        expect.objectContaining({
          severity: "error",
          code: "unknown_role",
          ruleId: "misspelt-route-role",
          ruleIndex: 1,
          message: expect.stringContaining('"reasonng"'),
        }),
      ]),
    );
  });

  it("warns about explicitly empty inline and named model chains", () => {
    const diagnostics = diagnoseRoutingTable({
      lists: { unused: { models: [] } },
      default: { models: [] },
    });

    expect(diagnostics.filter((diagnostic) => diagnostic.code === "empty_model_chain")).toEqual([
      expect.objectContaining({
        severity: "warning",
        message: expect.stringContaining('Named model list "unused"'),
      }),
      expect.objectContaining({
        severity: "warning",
        message: expect.stringContaining("empty inline model chain"),
      }),
    ]);
  });

  it("rejects task=coding as impossible and points to the scope dimension", () => {
    const diagnostics = diagnoseRoutingTable({
      rules: [
        {
          id: "compile",
          when: [{ provider: "task", value: "coding" }],
          use: { role: "coding" },
        },
      ],
    });

    expect(hasRoutingDiagnosticErrors(diagnostics)).toBe(true);
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "impossible_predicate_value",
          ruleId: "compile",
          ruleIndex: 0,
          predicateIndex: 0,
          message: expect.stringContaining("scope=coding"),
        }),
      ]),
    );
    expect(
      hasRoutingDiagnosticErrors(
        diagnoseRoutingTable({
          rules: [
            {
              id: "compile",
              when: [{ provider: "scope", value: "coding" }],
              use: { role: "coding" },
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it("reports a specific Flowdown rule shadowed by an earlier job rule", () => {
    const diagnostics = diagnoseRoutingTable({
      rules: [
        {
          id: "all-jobs",
          when: [{ provider: "task", value: "job" }],
          use: { role: "agentic" },
        },
        {
          id: "flowdown-plan",
          when: [
            { provider: "agent", value: "flowdown-compiler" },
            { provider: "task", value: "job" },
            { provider: "scope", value: "reasoning" },
          ],
          use: { role: "reasoning" },
        },
      ],
    });

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          code: "shadowed_rule",
          ruleId: "flowdown-plan",
          relatedRuleId: "all-jobs",
        }),
      ]),
    );
  });

  it("does not report shadowing when the specific Flowdown rule comes first", () => {
    expect(
      codes({
        rules: [
          {
            id: "flowdown-plan",
            when: [
              { provider: "agent", value: "flowdown-compiler" },
              { provider: "task", value: "job" },
              { provider: "scope", value: "reasoning" },
            ],
            use: { role: "reasoning" },
          },
          {
            id: "all-jobs",
            when: [{ provider: "task", value: "job" }],
            use: { role: "agentic" },
          },
        ],
      }),
    ).not.toContain("shadowed_rule");
  });

  it("warns when one broad rule catches both Flowdown stages", () => {
    const diagnostics = diagnoseRoutingTable({
      rules: [
        {
          id: "all-flowdown",
          when: [{ provider: "agent", value: "flowdown-compiler" }],
          use: { role: "agentic" },
        },
      ],
    });

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          code: "flowdown_stages_collapsed",
          ruleId: "all-flowdown",
        }),
      ]),
    );
    const collapsed = diagnostics.find((diagnostic) => diagnostic.code === "flowdown_stages_collapsed");
    expect(collapsed?.message).toContain("planning and compilation");
    expect(collapsed?.message).not.toContain("coordination");
  });

  it("allows planning and the coordinator to share a reasoning fallback", () => {
    expect(
      codes({
        rules: [
          {
            id: "flowdown-compile",
            when: [
              { provider: "agent", value: "flowdown-compiler" },
              { provider: "task", value: "job" },
              { provider: "scope", value: "coding" },
            ],
            use: { role: "coding" },
          },
          {
            id: "flowdown-reasoning",
            when: [{ provider: "scope", value: "reasoning" }],
            use: { role: "reasoning" },
          },
        ],
      }),
    ).not.toContain("flowdown_stages_collapsed");
  });

  it("keeps distinct planner, compiler and coordinator rules clean", () => {
    expect(
      codes({
        rules: [
          {
            id: "flowdown-plan",
            when: [
              { provider: "agent", value: "flowdown-compiler" },
              { provider: "task", value: "job" },
              { provider: "scope", value: "reasoning" },
            ],
            use: { role: "reasoning" },
          },
          {
            id: "flowdown-compile",
            when: [
              { provider: "agent", value: "flowdown-compiler" },
              { provider: "task", value: "job" },
              { provider: "scope", value: "coding" },
            ],
            use: { role: "coding" },
          },
          {
            id: "flowdown-coordinate",
            when: [
              { provider: "agent", value: "coordinator" },
              { provider: "task", value: "job" },
              { provider: "scope", value: "reasoning" },
            ],
            use: { role: "reasoning" },
          },
        ],
      }),
    ).not.toContain("flowdown_stages_collapsed");
  });

  it("ignores disabled earlier rules when checking reachability", () => {
    expect(
      codes({
        rules: [
          {
            id: "disabled-jobs",
            enabled: false,
            when: [{ provider: "task", value: "job" }],
            use: { role: "agentic" },
          },
          {
            id: "flowdown-compile",
            when: [
              { provider: "agent", value: "flowdown-compiler" },
              { provider: "task", value: "job" },
              { provider: "scope", value: "coding" },
            ],
            use: { role: "coding" },
          },
        ],
      }),
    ).not.toContain("shadowed_rule");
  });
});

describe("an Auto pick", () => {
  it("is a route with or without listed models, so it raises no empty-chain warning", () => {
    expect(
      codes({
        default: { auto: true },
        rules: [{ id: "coder", when: [{ provider: "agent", value: "coder" }], use: { auto: true } }],
      }),
    ).not.toContain("empty_model_chain");
  });

  it("flags malformed harness preferences in lists, rules, and default route while accepting valid ones", () => {
    const diagnostics = diagnoseRoutingTable({
      lists: { l1: { models: ["anthropic/claude-opus-4-8[harness=bogus]"] } },
      rules: [
        {
          id: "r1",
          when: [{ provider: "agent", value: "a" }],
          use: { models: ["anthropic/claude-opus-4-8[high,harness=claude]"] },
        },
      ],
      default: { models: ["anthropic/claude-opus-4-8[harness=]"] },
    });
    expect(diagnostics.filter((d) => d.code === "invalid_chain_entry")).toHaveLength(2);
    expect(hasRoutingDiagnosticErrors(diagnostics)).toBe(true);
  });
});
