import { beforeEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "./failover-error.js";
import { runWithModelFallback } from "./model-fallback.js";
import {
  makeConnectedModelFallbackCfg,
  resetModelFallbackFixture,
} from "./test-helpers/model-fallback-config-fixture.js";

const START = { provider: "anthropic", model: "claude-start" };
const NEXT = { provider: "anthropic", model: "claude-next" };

/** One walk from START down `chain`; the models asked, in order. */
async function walk(chain: string[], fail: Record<string, "rate_limit" | "model_not_found">) {
  const asked: string[] = [];
  const nextRecommendedModel = vi.fn(() => NEXT);
  const result = await runWithModelFallback({
    cfg: makeConnectedModelFallbackCfg({}),
    ...START,
    fallbacksOverride: chain,
    nextRecommendedModel,
    run: async (provider, model) => {
      asked.push(model);
      const reason = fail[model];
      if (reason) {
        throw new FailoverError(reason, { reason, provider, model });
      }
      return model;
    },
  });
  return { asked, attempts: result.attempts, nextRecommendedModel };
}

describe("the model that stands in for a refused one", () => {
  beforeEach(() => {
    resetModelFallbackFixture();
  });

  it("answers for the model the turn started on", async () => {
    const { asked, attempts } = await walk([], { "claude-start": "model_not_found" });
    expect(asked).toEqual(["claude-start", "claude-next"]);
    expect(attempts[0]).toMatchObject({ recommendationMoved: true });
  });

  it("doesn't answer for another entry of the provider that is refused after a limit", async () => {
    const { asked, attempts, nextRecommendedModel } = await walk(["anthropic/claude-other", "openai/gpt-last"], {
      "claude-start": "rate_limit",
      "claude-other": "model_not_found",
    });
    expect(asked).toEqual(["claude-start", "claude-other", "gpt-last"]);
    expect(nextRecommendedModel).not.toHaveBeenCalled();
    expect(attempts.some((attempt) => attempt.recommendationMoved)).toBe(false);
  });
});
