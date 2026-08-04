import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import {
  assertSessionFitsCandidateModel,
  candidateModelFitsThread,
  formatContextFit,
  formatModelFitRefusal,
  MODEL_FIT_DOWNSIZE_MARGIN,
} from "./model-fit-check.js";

function entry(inputTokens?: number): SessionEntry {
  return { sessionId: "sess-1", updatedAt: Date.now(), inputTokens };
}

describe("assertSessionFitsCandidateModel", () => {
  it("allows the switch on a fresh session (no input tokens recorded)", () => {
    const result = assertSessionFitsCandidateModel({
      entry: entry(),
      candidateProvider: "openai-codex",
      candidateModel: "gpt-5.4",
      candidateContextWindow: 128_000,
    });
    expect(result.ok).toBe(true);
  });

  it("allows the switch when the candidate window comfortably holds the thread", () => {
    const result = assertSessionFitsCandidateModel({
      entry: entry(40_000),
      candidateProvider: "openai-codex",
      candidateModel: "gpt-5.4",
      candidateContextWindow: 128_000,
    });
    expect(result.ok).toBe(true);
  });

  it("uses the fresh prompt snapshot instead of cumulative input usage", () => {
    const result = assertSessionFitsCandidateModel({
      entry: {
        ...entry(455_804),
        totalTokens: 240_223,
        totalTokensFresh: true,
      },
      candidateProvider: "openai-codex",
      candidateModel: "gpt-5.6-terra",
      candidateContextWindow: 372_000,
    });

    expect(result.ok).toBe(true);
  });

  it("includes the final completion missing from the prompt snapshot", () => {
    const result = assertSessionFitsCandidateModel({
      entry: {
        ...entry(27_000),
        totalTokens: 27_000,
        totalTokensFresh: true,
        lastCallOutputTokens: 4_000,
      },
      candidateProvider: "anthropic",
      candidateModel: "claude-haiku",
      candidateContextWindow: 32_000,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.required).toBe(31_000);
    }
  });

  it("falls back to cumulative input usage when the prompt snapshot is stale", () => {
    const result = assertSessionFitsCandidateModel({
      entry: {
        ...entry(180_000),
        totalTokens: 40_000,
        totalTokensFresh: false,
      },
      candidateProvider: "openai-codex",
      candidateModel: "gpt-5.4",
      candidateContextWindow: 128_000,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.required).toBe(180_000);
    }
  });

  it("refuses when required * margin >= candidate window", () => {
    const required = 180_000;
    const result = assertSessionFitsCandidateModel({
      entry: entry(required),
      candidateProvider: "openai-codex",
      candidateModel: "gpt-5.4",
      candidateContextWindow: 128_000,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.kind).toBe("MODEL_TOO_SMALL");
      expect(result.refusal.candidate).toBe("openai-codex/gpt-5.4");
      expect(result.refusal.candidateContextWindow).toBe(128_000);
      expect(result.refusal.required).toBe(required);
    }
  });

  it("refuses at the downsize margin boundary", () => {
    const window = 128_000;
    const required = Math.ceil(window / MODEL_FIT_DOWNSIZE_MARGIN); // smallest required that fails
    const result = assertSessionFitsCandidateModel({
      entry: entry(required),
      candidateProvider: "openai-codex",
      candidateModel: "gpt-5.4",
      candidateContextWindow: window,
      currentContextWindow: 200_000,
    });
    expect(result.ok).toBe(false);
  });

  it("allows an equal-window switch at high occupancy", () => {
    const result = assertSessionFitsCandidateModel({
      entry: entry(195_000),
      candidateProvider: "anthropic",
      candidateModel: "claude-haiku-next",
      candidateContextWindow: 200_000,
      currentContextWindow: 200_000,
    });
    expect(result.ok).toBe(true);
  });

  it("allows a larger-window switch at high occupancy", () => {
    const result = assertSessionFitsCandidateModel({
      entry: entry(195_000),
      candidateProvider: "anthropic",
      candidateModel: "claude-sonnet-next",
      candidateContextWindow: 250_000,
      currentContextWindow: 200_000,
    });
    expect(result.ok).toBe(true);
  });

  it("allows an equal-or-larger switch when the thread already exceeds the current window", () => {
    // Never strand an over-window thread on the model it is trying to leave.
    for (const candidateContextWindow of [200_000, 1_000_000]) {
      const result = assertSessionFitsCandidateModel({
        entry: entry(219_000),
        candidateProvider: "anthropic",
        candidateModel: "claude-opus-next",
        candidateContextWindow,
        currentContextWindow: 200_000,
      });
      expect(result.ok).toBe(true);
    }
  });

  it("allows the switch when window is unknown (cache miss on never-used model)", () => {
    // Lenient on unknown: refusing first-touch would block legit switches
    // to models whose window hasn't been cached yet. The LLM call surfaces
    // a clearer error if it really is too small.
    const result = assertSessionFitsCandidateModel({
      entry: entry(180_000),
      candidateProvider: "custom-provider",
      candidateModel: "unknown-model",
      candidateContextWindow: undefined,
    });
    expect(result.ok).toBe(true);
  });

  it("allows the switch when window is 0 (treated as unknown)", () => {
    const result = assertSessionFitsCandidateModel({
      entry: entry(180_000),
      candidateProvider: "custom-provider",
      candidateModel: "broken-model",
      candidateContextWindow: 0,
    });
    expect(result.ok).toBe(true);
  });
});

describe("candidateModelFitsThread", () => {
  it("fits a fresh thread (no recorded usage)", () => {
    expect(candidateModelFitsThread({ requiredTokens: 0, candidateContextWindow: 8_000 })).toBe(
      true,
    );
  });

  it("fits when the known window comfortably holds the thread", () => {
    expect(
      candidateModelFitsThread({ requiredTokens: 40_000, candidateContextWindow: 128_000 }),
    ).toBe(true);
  });

  it("allows an equal-window move", () => {
    expect(
      candidateModelFitsThread({
        requiredTokens: 195_000,
        candidateContextWindow: 200_000,
        currentContextWindow: 200_000,
      }),
    ).toBe(true);
  });

  it("allows a larger-window move", () => {
    expect(
      candidateModelFitsThread({
        requiredTokens: 195_000,
        candidateContextWindow: 250_000,
        currentContextWindow: 200_000,
      }),
    ).toBe(true);
  });

  it("allows an equal-window move even when the thread exceeds both windows", () => {
    // The 2026-08-03 deadlock: an over-window (or over-estimated) thread was
    // refused every sideways move, stranding it on the model it was trying to
    // leave while compaction kept running against that smaller window.
    expect(
      candidateModelFitsThread({
        requiredTokens: 219_000,
        candidateContextWindow: 200_000,
        currentContextWindow: 200_000,
      }),
    ).toBe(true);
  });

  it("allows an upgrade to a much larger window when the thread exceeds the current one", () => {
    expect(
      candidateModelFitsThread({
        requiredTokens: 219_000,
        candidateContextWindow: 1_000_000,
        currentContextWindow: 200_000,
      }),
    ).toBe(true);
  });

  it("allows a downsize within the 5% estimate cushion", () => {
    expect(
      candidateModelFitsThread({
        requiredTokens: 190_000,
        candidateContextWindow: 200_000,
        currentContextWindow: 250_000,
      }),
    ).toBe(true);
  });

  it("refuses a downsize beyond the 5% estimate cushion", () => {
    expect(
      candidateModelFitsThread({
        requiredTokens: 191_000,
        candidateContextWindow: 200_000,
        currentContextWindow: 250_000,
      }),
    ).toBe(false);
  });

  it("does not fit when required * margin >= known window", () => {
    expect(
      candidateModelFitsThread({ requiredTokens: 180_000, candidateContextWindow: 128_000 }),
    ).toBe(false);
  });

  it("does not fit at the margin boundary", () => {
    const window = 128_000;
    const required = Math.ceil(window / MODEL_FIT_DOWNSIZE_MARGIN);
    expect(
      candidateModelFitsThread({
        requiredTokens: required,
        candidateContextWindow: window,
        currentContextWindow: 200_000,
      }),
    ).toBe(false);
  });

  it("uses the downsize cushion when the current window is unknown", () => {
    expect(
      candidateModelFitsThread({
        requiredTokens: 191_000,
        candidateContextWindow: 200_000,
      }),
    ).toBe(false);
  });

  it("fits when the window is unknown (cache miss, lenient)", () => {
    expect(
      candidateModelFitsThread({ requiredTokens: 180_000, candidateContextWindow: undefined }),
    ).toBe(true);
  });

  it("fits when the window is 0 (treated as unknown)", () => {
    expect(candidateModelFitsThread({ requiredTokens: 180_000, candidateContextWindow: 0 })).toBe(
      true,
    );
  });
});

describe("formatContextFit", () => {
  it("names both numbers for a known window", () => {
    const msg = formatContextFit(180_000, 128_000);
    expect(msg).toContain("128k");
    expect(msg).toContain("180k");
  });

  it("renders an unknown window as 'unknown'", () => {
    expect(formatContextFit(180_000, 0)).toContain("unknown");
  });
});

describe("formatModelFitRefusal", () => {
  it("renders a clear message naming both numbers", () => {
    const msg = formatModelFitRefusal({
      kind: "MODEL_TOO_SMALL",
      candidate: "openai-codex/gpt-5.4",
      candidateContextWindow: 128_000,
      required: 180_000,
    });
    expect(msg).toContain("openai-codex/gpt-5.4");
    expect(msg).toContain("128k");
    expect(msg).toContain("180k");
  });

  it("renders 1M windows as 'M' rather than '1000k'", () => {
    const msg = formatModelFitRefusal({
      kind: "MODEL_TOO_SMALL",
      candidate: "anthropic/claude-sonnet-4-6",
      candidateContextWindow: 1_000_000,
      required: 950_000,
    });
    expect(msg).toContain("1M");
    expect(msg).not.toContain("1000k");
  });
});
