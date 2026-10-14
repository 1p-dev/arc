import { describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import { resolveCompactionCharsPerToken } from "./compaction.js";

type ModelArg = Parameters<typeof resolveCompactionCharsPerToken>[0];

/** An Anthropic row on the given tokenizer generation, as the shipped catalogue has it. */
function anthropicRowOn(tokenizerFamily: string): ModelArg {
  const { provider, id } = realCatalogue.where(
    `an Anthropic row on the ${tokenizerFamily} tokenizer`,
    (row) => row.provider === "anthropic" && row.tokenizerFamily === tokenizerFamily,
  );
  return { provider, id } as ModelArg;
}

describe("resolveCompactionCharsPerToken", () => {
  it("charges the newer Anthropic tokenizer at 2.9 characters per token", () => {
    expect(resolveCompactionCharsPerToken(anthropicRowOn("anthropic-4.7+"))).toBe(2.9);
  });

  it("falls back to the legacy ratio only for a genuinely unknown model", () => {
    const legacy = 4 / 1.2;
    expect(resolveCompactionCharsPerToken(undefined)).toBeCloseTo(legacy, 10);
    expect(resolveCompactionCharsPerToken({ provider: "custom", id: "mystery-model" } as ModelArg)).toBeCloseTo(
      legacy,
      10,
    );
  });

  it("resolves the o200k seed for OpenAI and Codex models", () => {
    // Codex used to fall through to legacy 3.33 because its rows carried no
    // tokenizer family; the compaction log then printed estimates ~30% high
    // beside provider verdicts (measured ~4.3 on a production session).
    for (const provider of ["openai-codex", "openai"]) {
      const { id } = realCatalogue.where(
        `a ${provider} row on the openai-o200k tokenizer`,
        (row) => row.provider === provider && row.tokenizerFamily === "openai-o200k",
      );
      expect(resolveCompactionCharsPerToken({ provider, id } as ModelArg)).toBeCloseTo(4.0, 10);
    }
  });
});

// No shipped row is on the older Anthropic tokenizer any more (Claude Haiku 4.5 was the last), so the older generation is
// read from the fixture's row on it (test/fixtures/models/player-one-fixture-l22.jsonc).
describe("resolveCompactionCharsPerToken on the older Anthropic tokenizer", () => {
  useFixtureCatalogue();

  it("charges the older Anthropic tokenizer at 4.2 characters per token, more than the newer one's 2.9", () => {
    const { provider, id } = fixtureModel("pre-47-small");
    const pre = resolveCompactionCharsPerToken({ provider, id } as ModelArg);
    expect(pre).toBe(4.2);
    // The whole point: the old single constant sat between 4.2 and 2.9 and was wrong in opposite directions for each.
    expect(pre).toBeGreaterThan(2.9);
  });
});
