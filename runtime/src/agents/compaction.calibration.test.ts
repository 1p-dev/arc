import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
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
  it("charges the two Anthropic tokenizer generations differently", () => {
    const pre = resolveCompactionCharsPerToken(anthropicRowOn("anthropic-pre-4.7"));
    const post = resolveCompactionCharsPerToken(anthropicRowOn("anthropic-4.7+"));
    expect(pre).toBe(4.2);
    expect(post).toBe(2.9);
    // The whole point: the old single constant sat between these two and was
    // wrong in opposite directions for each.
    expect(pre).toBeGreaterThan(post);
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
