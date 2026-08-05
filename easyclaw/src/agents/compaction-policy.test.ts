import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS,
  MIN_COMPACTOR_SOURCE_INPUT_RATIO,
  resolveCompactionPolicy,
  resolveCompactorInputBudget,
} from "./compaction-policy.js";

function turns(...tokens: number[]) {
  return tokens.map((tokenCount, index) => ({
    turnId: `turn-${index + 1}`,
    tokens: tokenCount,
    complete: true,
  }));
}

describe("resolveCompactionPolicy", () => {
  it.each([16_000, 32_000, 64_000, 128_000, 1_000_000])(
    "keeps effective values inside a %i-token model window",
    (contextWindowTokens) => {
      const result = resolveCompactionPolicy({
        contextWindowTokens,
        configuredReserveTokens: 20_000,
        configuredKeepRecentTokens: 20_000,
        immutablePromptTokens: Math.floor(contextWindowTokens * 0.25),
        compactableTurns: turns(
          Math.floor(contextWindowTokens * 0.2),
          Math.floor(contextWindowTokens * 0.2),
          Math.max(500, Math.floor(contextWindowTokens * 0.05)),
        ),
        force: true,
      });

      expect(result.ok).toBe(true);
      expect(result.effectiveReserveTokens).toBeGreaterThan(0);
      expect(result.effectiveReserveTokens).toBeLessThan(contextWindowTokens);
      expect(result.effectiveKeepRecentTokens).toBeLessThanOrEqual(
        contextWindowTokens - result.immutablePromptTokens - result.effectiveReserveTokens,
      );
      expect(result.compactablePrefixTokens).toBeGreaterThan(0);
    },
  );

  it("recovers the diagnosed 32k shape at an exact complete-turn cut", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 32_000,
      configuredReserveTokens: 20_000,
      configuredKeepRecentTokens: 20_000,
      immutablePromptTokens: 23_000,
      compactableTurns: turns(4_000, 4_000, 1_500),
      observedContextTokens: 32_616,
      force: true,
    });

    expect(result).toMatchObject({
      ok: true,
      effectiveReserveTokens: 7_384,
      effectiveKeepRecentTokens: 1_500,
      compactablePrefixTokens: 8_000,
      cut: {
        throughTurnId: "turn-2",
        compactedTurns: 2,
        retainedTurns: 1,
      },
    });
    expect(result.clamps.map((clamp) => clamp.field)).toEqual([
      "reserveTokens",
      "keepRecentTokens",
    ]);
  });

  it("never cuts through a complete turn", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 32_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 1_500,
      immutablePromptTokens: 4_000,
      compactableTurns: turns(9_000, 500),
      force: false,
    });

    expect(result).toMatchObject({
      ok: true,
      compactablePrefixTokens: 9_000,
      effectiveKeepRecentTokens: 500,
      cut: { throughTurnId: "turn-1" },
    });
  });

  it("compacts one complete turn before a pending user suffix", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 32_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 20_000,
      immutablePromptTokens: 4_000,
      compactableTurns: [
        { turnId: "complete", tokens: 3_000, complete: true },
        { turnId: "pending", tokens: 500, complete: false },
      ],
      force: false,
    });

    expect(result).toMatchObject({
      ok: true,
      compactablePrefixTokens: 3_000,
      effectiveKeepRecentTokens: 500,
      cut: {
        throughTurnId: "complete",
        compactedTurns: 1,
        retainedTurns: 1,
      },
    });
  });

  it("protects consecutive incomplete turns as one verbatim suffix", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 32_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 20_000,
      immutablePromptTokens: 4_000,
      compactableTurns: [
        { turnId: "complete", tokens: 4_000, complete: true },
        { turnId: "pending-1", tokens: 400, complete: false },
        { turnId: "pending-2", tokens: 300, complete: false },
      ],
      force: false,
    });

    expect(result).toMatchObject({
      ok: true,
      compactablePrefixTokens: 4_000,
      effectiveKeepRecentTokens: 700,
      cut: {
        throughTurnId: "complete",
        compactedTurns: 1,
        retainedTurns: 2,
      },
    });
  });

  it("returns base_prompt_exceeds_model_window before inspecting history", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 16_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 4_000,
      immutablePromptTokens: 15_500,
      compactableTurns: [],
      force: true,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "base_prompt_exceeds_model_window",
      compactablePrefixTokens: 0,
    });
    expect(result.clamps.some((clamp) => clamp.field === "keepRecentTokens")).toBe(true);
  });

  it("does not partially retain a newest turn that cannot fit", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 16_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 4_000,
      immutablePromptTokens: 14_000,
      compactableTurns: turns(2_000, 1_500),
      force: true,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "newest_turn_exceeds_model_window",
      effectiveKeepRecentTokens: 1_500,
    });
  });

  it("classifies an oversized first pending turn before the no-history guard", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 16_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 4_000,
      immutablePromptTokens: 10_000,
      compactableTurns: [{ turnId: "pending", tokens: 5_500, complete: false }],
      force: false,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "newest_turn_exceeds_model_window",
      effectiveKeepRecentTokens: 5_500,
    });
  });

  it("reports when ordinary keep-recent consumes all real history", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 64_000,
      configuredReserveTokens: 8_000,
      configuredKeepRecentTokens: 20_000,
      immutablePromptTokens: 10_000,
      compactableTurns: turns(2_000, 3_000),
      force: false,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "keep_recent_consumed_history",
    });
    expect(result.clamps.some((clamp) => clamp.field === "keepRecentTokens")).toBe(true);
  });

  it("refines immutable prompt diagnostics from approximate overflow usage", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 64_000,
      configuredReserveTokens: 8_000,
      configuredKeepRecentTokens: 2_000,
      immutablePromptTokens: 10_000,
      observedContextTokens: 40_000,
      compactableTurns: turns(8_000, 2_000),
      force: true,
    });

    expect(result).toMatchObject({
      immutablePromptTokens: 30_000,
      immutablePromptSource: "observed_minus_transcript",
    });
  });
});

describe("resolveCompactorInputBudget", () => {
  it("reserves one summary allowance and the fixed estimation headroom", () => {
    const result = resolveCompactorInputBudget({
      contextWindowTokens: 64_000,
      fixedInputTokens: 2_000,
    });

    expect(result).toMatchObject({
      ok: true,
      checkpointOutputAllowanceTokens: DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS,
      reportOutputAllowanceTokens: 0,
      outputFramingAllowanceTokens: 64,
      headroomTokens: 1_000,
      inputBudgetTokens: 50_936,
      physicalOutputLimitTokens: 48_200,
    });
  });

  it("separates the soft summary target from the physical request-output limit", () => {
    const result = resolveCompactorInputBudget({
      contextWindowTokens: 64_000,
      providerMaxOutputTokens: 40_000,
      fixedInputTokens: 2_000,
    });

    expect(result).toMatchObject({
      ok: true,
      checkpointOutputAllowanceTokens: 10_000,
      reportOutputAllowanceTokens: 0,
      physicalOutputLimitTokens: 40_000,
    });
    expect(result.physicalOutputLimitTokens).toBeGreaterThan(
      result.checkpointOutputAllowanceTokens +
        result.reportOutputAllowanceTokens +
        result.outputFramingAllowanceTokens,
    );
  });

  it("does not reserve output for a removed companion artefact", () => {
    expect(
      resolveCompactorInputBudget({
        contextWindowTokens: 64_000,
        providerMaxOutputTokens: 32_000,
        fixedInputTokens: 2_000,
      }),
    ).toMatchObject({
      ok: true,
      checkpointOutputAllowanceTokens: 10_000,
      reportOutputAllowanceTokens: 0,
    });
  });

  it("clamps both allowances to the provider output cap", () => {
    const result = resolveCompactorInputBudget({
      contextWindowTokens: 32_000,
      providerInputAllowanceTokens: 16_000,
      providerMaxOutputTokens: 2_000,
      fixedInputTokens: 1_000,
    });

    expect(result.ok).toBe(true);
    expect(
      result.checkpointOutputAllowanceTokens + result.reportOutputAllowanceTokens,
    ).toBeLessThanOrEqual(2_000);
    expect(
      result.fixedInputTokens +
        result.inputBudgetTokens +
        result.checkpointOutputAllowanceTokens +
        result.reportOutputAllowanceTokens +
        result.outputFramingAllowanceTokens +
        result.headroomTokens,
    ).toBeLessThanOrEqual(result.providerContractTokens);
  });

  it("keeps a useful source chunk for a 32k compactor with 10k of fixed input", () => {
    const result = resolveCompactorInputBudget({
      contextWindowTokens: 32_000,
      fixedInputTokens: 10_000,
    });

    expect(result.ok).toBe(true);
    expect(result.inputBudgetTokens).toBeGreaterThanOrEqual(
      32_000 * MIN_COMPACTOR_SOURCE_INPUT_RATIO,
    );
    expect(result.reportOutputAllowanceTokens).toBe(0);
    expect(result.checkpointOutputAllowanceTokens).toBeGreaterThan(0);
    expect(
      result.fixedInputTokens +
        result.inputBudgetTokens +
        result.checkpointOutputAllowanceTokens +
        result.reportOutputAllowanceTokens +
        result.outputFramingAllowanceTokens +
        result.headroomTokens,
    ).toBeLessThanOrEqual(result.providerContractTokens);
  });

  it("returns a typed overflow when fixed input leaves no source budget", () => {
    expect(
      resolveCompactorInputBudget({
        contextWindowTokens: 16_000,
        fixedInputTokens: 15_999,
      }),
    ).toMatchObject({ ok: false, reason: "summary_request_overflow" });
  });
});

describe("compactor input budget clamp", () => {
  const turns = Array.from({ length: 20 }, (_, i) => ({
    turnId: `t${i}`,
    tokens: 10_000, // secret-scan-ok -- token count
    complete: true,
  }));

  function run(compactorInputBudgetTokens?: number) {
    return resolveCompactionPolicy({
      contextWindowTokens: 1_000_000, // secret-scan-ok -- token count
      configuredReserveTokens: 20_000, // secret-scan-ok -- token count
      configuredKeepRecentTokens: 5_000, // secret-scan-ok -- token count
      immutablePromptTokens: 1_000, // secret-scan-ok -- token count
      compactableTurns: turns,
      force: false,
      compactorInputBudgetTokens,
    });
  }

  it("leaves the prefix alone when it already fits one request", () => {
    const unclamped = run();
    const roomy = run(1_000_000);
    expect(roomy.ok).toBe(true);
    if (roomy.ok && unclamped.ok) {
      expect(roomy.compactablePrefixTokens).toBe(unclamped.compactablePrefixTokens);
    }
  });

  it("shrinks the prefix to what one request can carry", () => {
    // 200,000 tokens of transcript against a 120,000-token compactor budget.
    // Without this the policy hands over more than the compactor can accept and
    // the request dies at preflight, unrecoverably.
    const clamped = run(120_000);
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      expect(clamped.compactablePrefixTokens).toBeLessThanOrEqual(120_000);
      expect(clamped.clamps.some((c) => c.field === "compactablePrefixTokens")).toBe(true);
    }
  });

  it("keeps the cut on a complete turn boundary", () => {
    const clamped = run(115_000);
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      // Turns are 10,000 each, so any honest cut is a multiple of that.
      expect(clamped.compactablePrefixTokens % 10_000).toBe(0);
    }
  });

  it("still frees something rather than clamping down to nothing", () => {
    const clamped = run(120_000);
    expect(clamped.ok).toBe(true);
    if (clamped.ok) expect(clamped.compactablePrefixTokens).toBeGreaterThan(0);
  });
});

describe("compactor budget floor with an open trailing turn", () => {
  // The live 2026-08-05 shape: an incomplete final turn pins the retained
  // suffix, and the budget floor was discarded exactly when it mattered.
  const turns = [
    ...Array.from({ length: 20 }, (_, i) => ({
      turnId: `t${i}`,
      tokens: 10_000, // secret-scan-ok -- token count
      complete: true,
    })),
    { turnId: "open", tokens: 180, complete: false }, // secret-scan-ok -- token count
  ];

  function run(compactorInputBudgetTokens?: number) {
    return resolveCompactionPolicy({
      contextWindowTokens: 1_000_000, // secret-scan-ok -- token count
      configuredReserveTokens: 20_000, // secret-scan-ok -- token count
      configuredKeepRecentTokens: 5_000, // secret-scan-ok -- token count
      immutablePromptTokens: 1_000, // secret-scan-ok -- token count
      compactableTurns: turns,
      force: false,
      compactorInputBudgetTokens,
    });
  }

  it("honours the floor even though the suffix is pinned", () => {
    const clamped = run(120_000);
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      expect(clamped.compactablePrefixTokens).toBeLessThanOrEqual(120_000);
    }
  });

  it("reports the clamp from what selection actually did", () => {
    const clamped = run(120_000);
    if (clamped.ok) {
      const clamp = clamped.clamps.find((c) => c.field === "compactablePrefixTokens");
      expect(clamp?.reason).toBe("compactor_input_budget");
      // The reported effective figure must equal the real prefix, not the ask.
      expect(clamp?.effective).toBe(clamped.compactablePrefixTokens);
    }
  });

  it("leaves a pinned suffix alone when no floor is required", () => {
    const unclamped = run();
    expect(unclamped.ok).toBe(true);
    if (unclamped.ok) {
      expect(unclamped.clamps.some((c) => c.field === "compactablePrefixTokens")).toBe(false);
    }
  });
});
