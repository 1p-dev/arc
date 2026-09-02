import { afterEach, describe, expect, it } from "vitest";
import { MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import { resolveContextTokensForModel } from "./context.js";

/**
 * #573, the site the instrumentation finally named. The turn-end store write
 * (`updateSessionStoreAfterAgentRun` <- commands/agent.ts) handed
 * `agents.defaults.contextTokens` to this resolver as `contextTokensOverride`,
 * and an override is returned verbatim -- so a capped instance recorded the
 * cap as the window for every model.
 *
 * The live proof that the model never entered the calculation: a haiku session
 * whose curated window is 200,000 persisted 1,000,000.
 */
afterEach(() => {
  MODEL_CONTEXT_TOKEN_CACHE.clear();
});

describe("the turn-end writer records the model's window, capped", () => {
  it("codex terra under a 1M cap records 372,000, not the cap", () => {
    expect(
      resolveContextTokensForModel({
        provider: "openai-codex",
        model: "gpt-5.6-terra",
        contextTokensCap: 1_000_000,
        allowAsyncLoad: false,
      }),
    ).toBe(372_000);
  });

  it("haiku under a 1M cap records 200,000 -- the case that proved the model was ignored", () => {
    expect(
      resolveContextTokensForModel({
        provider: "anthropic",
        model: "claude-haiku-4-5-20251001",
        contextTokensCap: 1_000_000,
        allowAsyncLoad: false,
      }),
    ).toBe(200_000);
  });

  it("a cap BELOW the model's window still binds", () => {
    expect(
      resolveContextTokensForModel({
        provider: "openai-codex",
        model: "gpt-5.6-terra",
        contextTokensCap: 100_000,
        allowAsyncLoad: false,
      }),
    ).toBe(100_000);
  });

  it("a recorded window is still honoured as a window, and the cap still bounds it", () => {
    // The other meaning that used to share the parameter.
    expect(
      resolveContextTokensForModel({
        provider: "anthropic",
        model: "not-curated-anywhere",
        contextTokensOverride: 640_000,
        allowAsyncLoad: false,
      }),
    ).toBe(640_000);
    expect(
      resolveContextTokensForModel({
        provider: "anthropic",
        model: "not-curated-anywhere",
        contextTokensOverride: 640_000,
        contextTokensCap: 500_000,
        allowAsyncLoad: false,
      }),
    ).toBe(500_000);
  });
});
