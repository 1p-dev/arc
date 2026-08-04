import { describe, expect, it } from "vitest";
import {
  getModelFitStatus,
  getRecommendation,
  sortModels,
  modelVersion,
} from "@/components/ModelPickerModal";
import type { ModelChoice } from "@/monitors/hooks";

// Regression: a newer Claude flagship whose id carries a single-segment version
// (`claude-opus-5`, no minor) must outrank `claude-opus-4-8` in the picker, and
// the "Recommended" badge must follow the catalogue's `recommended` flag over
// the wire -- not a hardcoded model id. Both had drifted to Opus 4.8.

function model(partial: Partial<ModelChoice> & { id: string }): ModelChoice {
  return {
    name: partial.id,
    provider: "anthropic",
    ...partial,
  } as ModelChoice;
}

const OPUS_5 = model({
  id: "claude-opus-5",
  name: "Claude Opus 5",
  releasedAt: "2026-07-24",
  recommended: true,
  tagline: "Flagship Claude for complex agentic coding",
});
const OPUS_4_8 = model({
  id: "claude-opus-4-8",
  name: "Claude Opus 4.8",
  releasedAt: "2026-05-28",
});
const SONNET_5 = model({ id: "claude-sonnet-5", name: "Claude Sonnet 5", releasedAt: "2026-06-30" });
const FABLE_5 = model({ id: "claude-fable-5", name: "Claude Fable 5", releasedAt: "2026-06-09" });

describe("ModelPickerModal ordering", () => {
  it("sorts Opus 5 ahead of Opus 4.8 within the Opus tier", () => {
    const sorted = sortModels([OPUS_4_8, OPUS_5]).map((m) => m.id);
    expect(sorted).toEqual(["claude-opus-5", "claude-opus-4-8"]);
  });

  it("places Fable after Opus 5 and before Opus 4.8", () => {
    const sorted = sortModels([OPUS_4_8, SONNET_5, OPUS_5, FABLE_5]).map((m) => m.id);
    expect(sorted).toEqual([
      "claude-opus-5", // Opus tier, newest first
      "claude-fable-5",
      "claude-opus-4-8",
      "claude-sonnet-5", // Sonnet tier below Opus
    ]);
  });
});

describe("getRecommendation", () => {
  it("badges the row the catalogue marks recommended, whatever its id", () => {
    expect(getRecommendation(OPUS_5)?.label).toBe("Recommended");
    expect(getRecommendation(OPUS_5)?.tooltip).toContain("recommended default");
  });

  it("does not badge Opus 4.8 once it is no longer the recommended row", () => {
    expect(getRecommendation(OPUS_4_8)).toBeNull();
  });
});

describe("modelVersion", () => {
  it("scales a single-segment major so it outranks a MAJOR-MINOR predecessor", () => {
    // 5 -> 500 must beat claude-opus-4-8 -> 408; previously it returned 0.
    expect(modelVersion({ id: "claude-opus-5" })).toBeGreaterThan(
      modelVersion({ id: "claude-opus-4-8" }),
    );
  });
});

describe("getModelFitStatus", () => {
  it("allows a high-occupancy equal-window move", () => {
    expect(getModelFitStatus({ contextWindow: 200_000 }, 195_000, 200_000)).toBe("fits");
  });

  it("allows a high-occupancy move to a larger window", () => {
    expect(getModelFitStatus({ contextWindow: 250_000 }, 195_000, 200_000)).toBe("fits");
  });

  it("allows an equal-or-larger move when the thread exceeds both windows", () => {
    // Mirrors the gateway guard: never strand an over-window thread on the
    // model it is trying to leave (2026-08-03 deadlock).
    expect(getModelFitStatus({ contextWindow: 200_000 }, 219_000, 200_000)).toBe("fits");
    expect(getModelFitStatus({ contextWindow: 1_000_000 }, 219_000, 200_000)).toBe("fits");
  });

  it("uses the 5% cushion only when downsizing", () => {
    expect(getModelFitStatus({ contextWindow: 200_000 }, 190_000, 250_000)).toBe("fits");
    expect(getModelFitStatus({ contextWindow: 200_000 }, 191_000, 250_000)).toBe("too-small");
  });

  it("keeps unknown destination windows lenient", () => {
    expect(getModelFitStatus({}, 191_000, 250_000)).toBe("unknown");
  });
});
