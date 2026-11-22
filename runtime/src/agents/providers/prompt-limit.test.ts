import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { promptTokenLimit } from "./prompt-limit.js";

/**
 * Re-review of lane O, A: a GitHub Copilot row must never let a prompt past its default pricing tier, whichever client
 * sends it. Arc's agents compact before the window less a reserve of about 20K, and Copilot CLI through Arc's endpoint
 * is told `promptTokenLimit`, so both stay within the tier only while the window is no larger than the tier's prompt
 * limit. The limits are the API's model list for each row's default tier, read 22 Nov 2026 (`GET {api}/models`,
 * `billing.token_prices.default.max_prompt_tokens`, else `capabilities.limits.max_prompt_tokens` for a row with one
 * tier). A new Copilot row adds its own here.
 */
const DEFAULT_TIER_PROMPT_LIMIT: Record<string, number> = {
  "claude-sonnet-5.5": 200_000,
  "claude-opus-5.5": 200_000,
  "claude-fable-5.1": 200_000,
  "gpt-6-astra": 272_000,
  "gpt-6-sol": 272_000,
  "gpt-6-luna": 272_000,
  "gpt-6.1-sol": 272_000,
  "gemini-3.8-flash": 200_000,
  "gemini-4-argon": 200_000,
  "kimi-k3": 917_504,
  "gpt-4.1": 64_000,
};

describe("the prompt a GitHub Copilot row lets a client send", () => {
  const rows = realCatalogue.all().filter((handle) => handle.provider === "github-copilot");

  it("never passes the row's default pricing tier, for Arc's agents or for Copilot CLI", () => {
    expect(rows.length).toBeGreaterThan(0);
    for (const { id, row } of rows) {
      const tier = DEFAULT_TIER_PROMPT_LIMIT[id];
      expect(tier, `${id} has no recorded default-tier prompt limit`).toBeDefined();
      expect(row.contextWindow, id).toBeLessThanOrEqual(tier!);
      expect(promptTokenLimit("github-copilot", row), id).toBeLessThanOrEqual(tier!);
    }
  });

  it("is the whole default tier for Copilot CLI, not the tier less the output", () => {
    for (const { id, row } of rows) {
      expect(promptTokenLimit("github-copilot", row), id).toBe(row.contextWindow);
    }
  });
});

describe("the prompt any other row lets a client send", () => {
  it("is the window less the output, since the window holds both", () => {
    expect(promptTokenLimit("anthropic", { contextWindow: 1_000_000, maxTokens: 64_000 })).toBe(936_000);
    expect(promptTokenLimit("anthropic", { contextWindow: 64_000, maxTokens: 64_000 })).toBeUndefined();
    expect(promptTokenLimit("anthropic", {})).toBeUndefined();
  });
});
