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

  it("protects only the newest turn when earlier turns were also interrupted", () => {
    // An abandoned interrupted turn is history: the operator started another
    // one. Only `pending-2` is actually being served, so only it is verbatim.
    // The cut still lands on a turn start, so no orphaned toolUse survives into
    // the retained trail.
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
      compactablePrefixTokens: 4_400,
      effectiveKeepRecentTokens: 300,
      cut: {
        throughTurnId: "pending-1",
        compactedTurns: 2,
        retainedTurns: 1,
      },
    });
  });

  it("does not let one early interruption make a long thread uncompactable", () => {
    // The live customer failure (tenant.example.com, 2026-08-11). Turn 1 of 84 ended on a
    // toolUse because the operator sent their next message mid-tool-loop. The
    // old policy protected every turn from there to the end -- keepRecent
    // resolved to 1,126,211 tokens against a configured 5,000, the compactable
    // prefix was 0, and the thread was permanently stuck at 94% of its window.
    const turns = [
      { turnId: "t0", tokens: 5_000, complete: true },
      { turnId: "t1-interrupted", tokens: 5_000, complete: false },
      ...Array.from({ length: 20 }, (_, i) => ({
        turnId: `t${i + 2}`,
        tokens: 5_000,
        complete: true,
      })),
      { turnId: "newest", tokens: 600, complete: true },
    ];

    const result = resolveCompactionPolicy({
      contextWindowTokens: 372_000,
      configuredReserveTokens: 20_000,
      configuredKeepRecentTokens: 5_000,
      immutablePromptTokens: 20_000,
      compactableTurns: turns,
      force: false,
    });

    expect(result.ok).toBe(true);
    // Verbatim suffix is the newest turn, not the 21 turns after the interruption.
    expect(result.effectiveKeepRecentTokens).toBe(600);
    expect(result.compactablePrefixTokens).toBe(110_000);
  });

  it("still protects the newest turn while it is mid-tool-loop", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 32_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 1_000,
      immutablePromptTokens: 4_000,
      compactableTurns: [
        { turnId: "old", tokens: 6_000, complete: true },
        { turnId: "in-flight", tokens: 2_500, complete: false },
      ],
      force: false,
    });

    expect(result).toMatchObject({ ok: true, effectiveKeepRecentTokens: 2_500 });
    expect(result.clamps.some((clamp) => clamp.reason === "protected_incomplete_turn_suffix")).toBe(
      true,
    );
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

  it("names a single content-bearing turn as needing a split, not as empty history", () => {
    // A background run is one turn. Reporting it as no_real_history sent a
    // PAUSED mid-turn tool loop down the "nothing to do" path and the loop
    // could not resume -- the run died with "Easy compaction could not resume
    // the paused tool loop: no_real_history". Observed live on 2026-08-11.
    const result = resolveCompactionPolicy({
      contextWindowTokens: 32_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 5_000,
      immutablePromptTokens: 4_000,
      compactableTurns: [{ turnId: "job-kickoff", tokens: 6_000, complete: false }],
      force: false,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("single_turn_requires_split");
  });

  it("still reports genuinely empty history as no_real_history", () => {
    const result = resolveCompactionPolicy({
      contextWindowTokens: 32_000,
      configuredReserveTokens: 4_000,
      configuredKeepRecentTokens: 5_000,
      immutablePromptTokens: 4_000,
      compactableTurns: [],
      force: false,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("no_real_history");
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

describe("resolveCompactionPolicy immutable-prompt trust (planning/compaction/11)", () => {
  it("does not derive the immutable prompt from an observation the compacting family cannot read", () => {
    // A Sonnet-5 measurement minus an uncalibrated estimate is not a token count
    // of anything; on a prod tenant it inflated the immutable prompt 4x.
    const result = resolveCompactionPolicy({
      contextWindowTokens: 64_000,
      configuredReserveTokens: 8_000,
      configuredKeepRecentTokens: 2_000,
      immutablePromptTokens: 10_000,
      observedContextTokens: 40_000,
      observedMeasurementTrusted: false,
      compactableTurns: turns(8_000, 2_000),
      force: true,
    });

    expect(result).toMatchObject({
      immutablePromptTokens: 10_000,
      immutablePromptSource: "caller",
      observedMeasurementTrusted: false,
    });
  });

  it("keeps refining from a trusted observation, and treats an absent verdict as trusted", () => {
    const trusted = resolveCompactionPolicy({
      contextWindowTokens: 64_000,
      configuredReserveTokens: 8_000,
      configuredKeepRecentTokens: 2_000,
      immutablePromptTokens: 10_000,
      observedContextTokens: 40_000,
      observedMeasurementTrusted: true,
      compactableTurns: turns(8_000, 2_000),
      force: true,
    });
    expect(trusted).toMatchObject({
      immutablePromptTokens: 30_000,
      immutablePromptSource: "observed_minus_transcript",
      observedMeasurementTrusted: true,
    });
    const absent = resolveCompactionPolicy({
      contextWindowTokens: 64_000,
      configuredReserveTokens: 8_000,
      configuredKeepRecentTokens: 2_000,
      immutablePromptTokens: 10_000,
      observedContextTokens: 40_000,
      compactableTurns: turns(8_000, 2_000),
      force: true,
    });
    expect(absent).toMatchObject({ immutablePromptSource: "observed_minus_transcript" });
  });

  it("gives back the window a cross-family observation had eaten", () => {
    // The plan-11 second sighting: 372k window, true prompt ~66k, residual 268k.
    // With the inflated prompt only ~104k is left for history and the keep
    // preference is clamped down to fit; with the caller's figure ~305k is
    // left and the configured keep stands, so every cut retains more.
    const shape = {
      contextWindowTokens: 372_000,
      configuredReserveTokens: 20_000,
      configuredKeepRecentTokens: 120_000,
      immutablePromptTokens: 66_645,
      observedContextTokens: 700_503,
      compactableTurns: turns(...Array.from({ length: 40 }, () => 10_800)),
      force: false,
    };
    const inflated = resolveCompactionPolicy(shape);
    const gated = resolveCompactionPolicy({ ...shape, observedMeasurementTrusted: false });
    expect(inflated.immutablePromptTokens).toBeGreaterThan(260_000);
    expect(gated.immutablePromptTokens).toBe(66_645);
    expect(inflated.clamps.some((clamp) => clamp.field === "keepRecentTokens")).toBe(true);
    expect(gated.effectiveKeepRecentTokens).toBeGreaterThan(inflated.effectiveKeepRecentTokens);
    expect(gated.ok && inflated.ok).toBe(true);
    if (gated.ok && inflated.ok) {
      expect(gated.cut.retainedTokens).toBeGreaterThan(inflated.cut.retainedTokens);
    }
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

describe("open trailing turn pins the retained suffix", () => {
  // The compactor budget floor used to live here, forcing a larger retained
  // suffix so the prefix fitted one request. It is gone: nothing outside the
  // compactor models its capacity, and the compactor divides its own work.
  // What must remain is the pin itself -- an incomplete final turn is the exact
  // verbatim continuation boundary and cannot be moved for preference.
  const turns = [
    ...Array.from({ length: 20 }, (_, i) => ({
      turnId: `t${i}`,
      tokens: 10_000, // secret-scan-ok -- token count
      complete: true,
    })),
    { turnId: "open", tokens: 180, complete: false }, // secret-scan-ok -- token count
  ];

  it("retains only the open suffix and compacts everything before it", () => {
    const policy = resolveCompactionPolicy({
      contextWindowTokens: 1_000_000, // secret-scan-ok -- token count
      configuredReserveTokens: 20_000, // secret-scan-ok -- token count
      configuredKeepRecentTokens: 5_000, // secret-scan-ok -- token count
      immutablePromptTokens: 1_000, // secret-scan-ok -- token count
      compactableTurns: turns,
      force: false,
    });
    expect(policy.ok).toBe(true);
    if (policy.ok) {
      expect(policy.effectiveKeepRecentTokens).toBe(180);
      expect(policy.compactablePrefixTokens).toBe(200_000);
      // No prefix clamp exists any more, whatever the size.
      expect(policy.clamps.some((c) => c.field === "compactablePrefixTokens")).toBe(false);
    }
  });
});
