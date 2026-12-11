import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveCompactionReportFacts } from "../../gateway/compaction-report-facts.js";
import { resetCalibrationForTest } from "../../sessions/tokenizer-calibration.js";
import { MINIMUM_COMPACTION_SAVINGS_TOKENS } from "../compaction-boundaries.js";
import { scanCompactionGeneration } from "../compaction-generation.js";
import {
  createPlayerOneCompactionContinuationGate,
  createPlayerOneCompactionScheduler,
} from "../compaction-scheduler.js";
import type { CompactionStatusEdgeData } from "../compaction-status.js";
import { resolveCompactionCharsPerToken } from "../compaction.js";
import { __testing as compactTesting } from "./compact.js";

function userMsg(chars: number): AgentMessage {
  return { role: "user", content: "x".repeat(chars), timestamp: 1 } as AgentMessage;
}

function summaryMsg(chars: number): AgentMessage {
  return {
    role: "compactionSummary",
    summary: "s".repeat(chars),
    tokensBefore: 100_000,
    timestamp: 2,
  } as unknown as AgentMessage;
}

function completedEdgeEntry(params: {
  operationId: string;
  reductiveness: {
    sourcePrefixTokens: number;
    replacementTokens: number;
    minimumSavingsTokens: number;
    savingsTokens: number;
  };
  summaryUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?: number };
}) {
  return {
    type: "message",
    id: `status-${params.operationId}`,
    message: {
      role: "user",
      content: "compaction completed",
      timestamp: 3,
      playerOneSystem: {
        type: "compaction",
        data: {
          source: "compaction",
          event: "status",
          state: "completed",
          operationId: params.operationId,
          details: {
            reductiveness: params.reductiveness,
            ...(params.summaryUsage ? { summaryUsage: params.summaryUsage } : {}),
          },
        },
      },
    },
  };
}

describe("model-aware compaction token accounting (T-1203)", () => {
  beforeEach(() => {
    resetCalibrationForTest();
  });

  it("reuses tokenizer-calibration ratios per family without a new table", () => {
    const opusRatio = resolveCompactionCharsPerToken({ provider: "anthropic", id: "claude-opus-5-5" });
    const openaiRatio = resolveCompactionCharsPerToken({ provider: "openai", id: "gpt-6.2-astra" });
    expect(opusRatio).toBe(2.5);
    expect(openaiRatio).toBe(4.0);

    const opusEstimator = compactTesting.createModelMessageTokenEstimator(opusRatio);
    const openaiEstimator = compactTesting.createModelMessageTokenEstimator(openaiRatio);
    const summary = summaryMsg(41_716);

    expect(opusEstimator(summary)).toBe(16_687);
    expect(openaiEstimator(summary)).toBe(10_429);
    expect(openaiEstimator(summary)).toBe(estimateTokens(summary));
  });

  it("counts both source and replacement on the same model-aware basis so nonReductive never falsely flips", () => {
    const opusEstimator = compactTesting.createModelMessageTokenEstimator(
      resolveCompactionCharsPerToken({ provider: "anthropic", id: "claude-opus-5-5" }),
    );
    const retained = userMsg(10_000);
    // Just reductive: replacement is 1 token smaller than source prefix under 2.5 chars/token.
    const prefixReductive = userMsg(25_000); // 10,000 tokens at 2.5 c/t
    const summarySmaller = summaryMsg(24_997); // 9,999 tokens at 2.5 c/t
    const reductive = compactTesting.measureCompactionReductiveness({
      sourceContextMessages: [prefixReductive, retained],
      replacementContextMessages: [summarySmaller, retained],
      replacementCheckpointMessages: [summarySmaller],
      estimateTokensFn: opusEstimator,
    });
    expect(reductive).toBeDefined();
    expect(reductive!.diagnostics.sourcePrefixTokens).toBe(10_000);
    expect(reductive!.diagnostics.replacementTokens).toBe(9_999);
    expect(reductive!.diagnostics.savingsTokens).toBe(1);
    const nonReductiveBelow = reductive!.replacementContextTokens >= reductive!.sourceContextTokens;
    expect(nonReductiveBelow).toBe(false);

    // At the threshold: replacement equals source prefix -> nonReductive = true -> scheduler fails closed.
    const summaryEqual = summaryMsg(25_000); // 10,000 tokens at 2.5 c/t
    const atThreshold = compactTesting.measureCompactionReductiveness({
      sourceContextMessages: [prefixReductive, retained],
      replacementContextMessages: [summaryEqual, retained],
      replacementCheckpointMessages: [summaryEqual],
      estimateTokensFn: opusEstimator,
    });
    expect(atThreshold).toBeDefined();
    expect(atThreshold!.diagnostics.savingsTokens).toBe(0);
    const nonReductiveAt = atThreshold!.replacementContextTokens >= atThreshold!.sourceContextTokens;
    expect(nonReductiveAt).toBe(true);

    const gateReductive = createPlayerOneCompactionContinuationGate();
    expect(
      gateReductive.resolvePausedCompaction({
        cause: "output_allowance_exhausted",
        ok: true,
        compacted: true,
        nonReductive: nonReductiveBelow,
        tokensBefore: 190_000,
        tokensAfter: 100_000,
        triggerTokens: 180_000,
      }),
    ).toEqual({ action: "resume_after_compaction" });

    const gateNonReductive = createPlayerOneCompactionContinuationGate();
    expect(
      gateNonReductive.resolvePausedCompaction({
        cause: "output_allowance_exhausted",
        ok: true,
        compacted: true,
        nonReductive: nonReductiveAt,
        tokensBefore: 190_000,
        tokensAfter: 100_000,
        triggerTokens: 180_000,
      }),
    ).toEqual({ action: "impossible_fit", reason: "base_prompt_exceeds_model_window" });
  });

  it("tests latestCompactionNonReductive threshold (999 vs 1,000) and keeps provider summaryUsage isolated from it", () => {
    const opusEstimator = compactTesting.createModelMessageTokenEstimator(
      resolveCompactionCharsPerToken({ provider: "anthropic", id: "claude-opus-5-5" }),
    );
    const retained = userMsg(10_000);
    const prefix = userMsg(25_000); // 10,000 tokens at 2.5 c/t

    // 999 tokens saved -> below MINIMUM_COMPACTION_SAVINGS_TOKENS (1,000) -> disarms automatic trigger.
    const summary999 = summaryMsg(22_502); // Math.ceil(22502 / 2.5) = 9,001 -> savings = 999
    const meas999 = compactTesting.measureCompactionReductiveness({
      sourceContextMessages: [prefix, retained],
      replacementContextMessages: [summary999, retained],
      replacementCheckpointMessages: [summary999],
      estimateTokensFn: opusEstimator,
    })!;
    expect(meas999.diagnostics.savingsTokens).toBe(MINIMUM_COMPACTION_SAVINGS_TOKENS - 1);
    const scan999 = scanCompactionGeneration({
      entries: [completedEdgeEntry({ operationId: "op-999", reductiveness: meas999.diagnostics })],
      model: "anthropic/claude-opus-5-5",
      rearmBoundaryTokens: 160_000,
      triggerBoundaryTokens: 180_000,
    });
    expect(scan999.latestCompactionNonReductive).toBe(true);
    const boundaries = {
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 170_000,
      compactionTriggerTokens: 180_000,
      reasons: [],
    };
    const disarmedScheduler = createPlayerOneCompactionScheduler({
      boundaries,
      measuredTrigger: true,
      measuredTriggerArmed: !scan999.latestCompactionNonReductive,
    });
    expect(disarmedScheduler.observeMeasuredPromptTokens(185_000)).toBeUndefined();

    // 1,000 tokens saved -> meets threshold even if provider summaryUsage differs slightly.
    const summary1000 = summaryMsg(22_500); // 9,000 tokens -> savings = 1,000
    const meas1000 = compactTesting.measureCompactionReductiveness({
      sourceContextMessages: [prefix, retained],
      replacementContextMessages: [summary1000, retained],
      replacementCheckpointMessages: [summary1000],
      estimateTokensFn: opusEstimator,
    })!;
    expect(meas1000.diagnostics.savingsTokens).toBe(MINIMUM_COMPACTION_SAVINGS_TOKENS);
    const entry1000 = completedEdgeEntry({
      operationId: "op-1000",
      reductiveness: meas1000.diagnostics,
      // Even if provider text tokens (9,100) alone would sit 100 above the matched estimate,
      // the scheduler decision stays on the matched reductiveness pair while the report uses output - reasoning.
      summaryUsage: { input: 1_000, output: 11_100, cacheRead: 9_000, cacheWrite: 0, reasoning: 2_000 },
    });
    const scan1000 = scanCompactionGeneration({
      entries: [entry1000],
      model: "anthropic/claude-opus-5-5",
      rearmBoundaryTokens: 160_000,
      triggerBoundaryTokens: 180_000,
    });
    expect(scan1000.latestCompactionNonReductive).toBe(false);
    const armedScheduler = createPlayerOneCompactionScheduler({
      boundaries,
      measuredTrigger: true,
      measuredTriggerArmed: !scan1000.latestCompactionNonReductive,
    });
    expect(armedScheduler.observeMeasuredPromptTokens(185_000)).toMatchObject({
      cause: "measured_threshold",
      measuredPromptTokens: 185_000,
    });

    const reportFacts = deriveCompactionReportFacts([
      {
        operationId: "op-1000",
        state: "completed",
        data: entry1000.message.playerOneSystem.data as unknown as CompactionStatusEdgeData["data"],
      },
    ]);
    expect(reportFacts.sizes).toEqual({
      sourcePrefixTokens: 10_000,
      replacementTokens: 9_100,
      savingsTokens: 900,
      reasoningTokens: 2_000,
    });
  });

  it("replays Mai's three real 2 Dec compactions (00:08, 13:58, 06:34) with unchanged decisions", () => {
    const opusEstimator = compactTesting.createModelMessageTokenEstimator(
      resolveCompactionCharsPerToken({ provider: "anthropic", id: "claude-opus-5-5" }),
    );
    const cases = [
      {
        label: "00:08 (target 20k)",
        prefixChars: 405_210 * 4,
        suffixChars: 6_653 * 4,
        summaryChars: 41_716,
        beforeReplacement: 10_429,
        afterReplacement: 16_687,
      },
      {
        label: "13:58 (target 10k)",
        prefixChars: 437_140 * 4,
        suffixChars: 5_478 * 4,
        summaryChars: 26_335,
        beforeReplacement: 6_584,
        afterReplacement: 10_534,
      },
      {
        label: "06:34 (target 10k)",
        prefixChars: 333_335 * 4,
        suffixChars: 8_493 * 4,
        summaryChars: 25_094,
        beforeReplacement: 6_274,
        afterReplacement: 10_038,
      },
    ] as const;

    for (const item of cases) {
      const prefix = userMsg(item.prefixChars);
      const suffix = userMsg(item.suffixChars);
      const summary = summaryMsg(item.summaryChars);

      const before = compactTesting.measureCompactionReductiveness({
        sourceContextMessages: [prefix, suffix],
        replacementContextMessages: [summary, suffix],
        replacementCheckpointMessages: [summary],
        estimateTokensFn: estimateTokens,
      })!;
      const after = compactTesting.measureCompactionReductiveness({
        sourceContextMessages: [prefix, suffix],
        replacementContextMessages: [summary, suffix],
        replacementCheckpointMessages: [summary],
        estimateTokensFn: opusEstimator,
      })!;

      expect(before.diagnostics.replacementTokens, item.label).toBe(item.beforeReplacement);
      expect(after.diagnostics.replacementTokens, item.label).toBe(item.afterReplacement);
      expect(after.diagnostics.sourcePrefixTokens - after.diagnostics.replacementTokens).toBe(
        after.diagnostics.savingsTokens,
      );

      // Decision 1: nonReductive unchanged (false -> false).
      expect(before.replacementContextTokens >= before.sourceContextTokens, item.label).toBe(false);
      expect(after.replacementContextTokens >= after.sourceContextTokens, item.label).toBe(false);

      // Decision 2: latestCompactionNonReductive unchanged (false -> false).
      const beforeScan = scanCompactionGeneration({
        entries: [completedEdgeEntry({ operationId: `before-${item.label}`, reductiveness: before.diagnostics })],
        model: "anthropic/claude-opus-5-5",
        rearmBoundaryTokens: 800_000,
        triggerBoundaryTokens: 900_000,
      });
      const afterScan = scanCompactionGeneration({
        entries: [completedEdgeEntry({ operationId: `after-${item.label}`, reductiveness: after.diagnostics })],
        model: "anthropic/claude-opus-5-5",
        rearmBoundaryTokens: 800_000,
        triggerBoundaryTokens: 900_000,
      });
      expect(beforeScan.latestCompactionNonReductive, item.label).toBe(false);
      expect(afterScan.latestCompactionNonReductive, item.label).toBe(false);
    }
  });
});
