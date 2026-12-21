/**
 * The first turn that meets a model's own usage limit (a router's per-model 429) with no fallback to move to
 * names the model and when it resets, as the card does from the next turn on. The reporter that records the
 * cooldown is faked, so the test is about what the run does with its verdict; the words come from the card's own
 * builder (model-fallback-failure.test.ts pins them).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams as baseParams,
} from "./run.overflow-compaction.harness.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

const reporter = vi.hoisted(() => ({
  verdict: undefined as Record<string, unknown> | undefined,
}));

vi.mock("../cooldown/provider-account-failure.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cooldown/provider-account-failure.js")>()),
  createProviderAccountFailureReporter: () => ({
    report: async () => reporter.verdict,
  }),
}));

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let buildPayloads: ReturnType<typeof vi.fn>;

const FIRST_429 = "429 usage_limit_reached: The usage limit has been reached";

function limitedAttempt(): EmbeddedRunAttemptResult {
  return makeAttemptResult({
    assistantTexts: [],
    lastAssistant: {
      role: "assistant",
      stopReason: "error",
      errorMessage: FIRST_429,
      provider: "cliproxy",
      model: "gpt-6.2-astra",
      content: [],
    } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
  });
}

function failureTextOfLastPayloadCall(): unknown {
  const call = buildPayloads.mock.calls.at(-1)?.[0] as { failureText?: unknown } | undefined;
  return call?.failureText;
}

describe("the first 429 turn on a model with no fallback", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    const helpers = await import("../pi-embedded-helpers.js");
    vi.mocked(helpers.isFailoverAssistantError).mockReturnValue(true);
    vi.mocked(helpers.isRateLimitAssistantError).mockReturnValue(true);
    buildPayloads = vi.mocked((await import("./run/payloads.js")).buildEmbeddedRunPayloads);
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    buildPayloads.mockClear();
    mockedRunEmbeddedAttempt.mockResolvedValue(limitedAttempt());
  });

  it("names the model and its reset from the per-model cooldown it just recorded", async () => {
    const until = Date.now() + 2 * 60 * 60 * 1000;
    reporter.verdict = {
      failoverReason: "rate_limit",
      profileFailureReason: null,
      shouldRotate: true,
      genuineRateLimit: false,
      message: FIRST_429,
      cooldownUntil: until,
    };

    await runEmbeddedPiAgent({ ...baseParams, provider: "cliproxy", model: "gpt-6.2-astra" });

    const text = String(failureTextOfLastPayloadCall());
    expect(text).toContain("Usage limit reached for cliproxy/gpt-6.2-astra");
    expect(text).toMatch(/resets (at \d\d:\d\d UTC|on \d{4}-\d\d-\d\d at \d\d:\d\d UTC)/);
    expect(text).toContain("Other models on");
    expect(text).not.toContain("API rate limit reached");
  });

  it("keeps the generic words when the cooldown has no usable reset", async () => {
    reporter.verdict = {
      failoverReason: "rate_limit",
      profileFailureReason: null,
      shouldRotate: true,
      genuineRateLimit: false,
      message: FIRST_429,
      cooldownUntil: Date.now() - 1_000,
    };

    await runEmbeddedPiAgent({ ...baseParams, provider: "cliproxy", model: "gpt-6.2-astra" });

    expect(failureTextOfLastPayloadCall()).toBeUndefined();
  });

  it("leaves an account-wide limit to its own words (a genuine rate limit is not a model's)", async () => {
    reporter.verdict = {
      failoverReason: "rate_limit",
      profileFailureReason: "rate_limit",
      shouldRotate: true,
      genuineRateLimit: true,
      message: FIRST_429,
      cooldownUntil: Date.now() + 60 * 60 * 1000,
    };

    await runEmbeddedPiAgent({ ...baseParams, provider: "cliproxy", model: "gpt-6.2-astra" });

    expect(failureTextOfLastPayloadCall()).toBeUndefined();
  });
});
