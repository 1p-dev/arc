import { describe, expect, it } from "vitest";
import { resolveCompactionCharsPerToken } from "./compaction.js";

type ModelArg = Parameters<typeof resolveCompactionCharsPerToken>[0];

const HAIKU_4_5 = { provider: "anthropic", id: "claude-haiku-4-5-20251001" } as ModelArg;
const SONNET_5 = { provider: "anthropic", id: "claude-sonnet-5" } as ModelArg;

describe("resolveCompactionCharsPerToken", () => {
  it("charges the two Anthropic tokenizer generations differently", () => {
    const pre = resolveCompactionCharsPerToken(HAIKU_4_5);
    const post = resolveCompactionCharsPerToken(SONNET_5);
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
    expect(resolveCompactionCharsPerToken({ provider: "openai-codex", id: "gpt-5.6-terra" } as ModelArg)).toBeCloseTo(
      4.0,
      10,
    );
    expect(resolveCompactionCharsPerToken({ provider: "openai", id: "gpt-6-luna" } as ModelArg)).toBeCloseTo(4.0, 10);
  });
});
