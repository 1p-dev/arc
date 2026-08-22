import { describe, expect, it } from "vitest";
import { resolveModelRow } from "@/lib/resolveModelRow";

/**
 * #573. `models.list` carries the same model id under more than one provider
 * with different context windows. A bare id is therefore not a key, and the
 * old lookups took the first row in list order: right about half the time,
 * never obviously wrong, and invisible wherever the two windows happened to
 * match. These are the rows {f1d} read on mai.
 */
const ROWS = [
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai", contextWindow: 1_050_000 },
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai-codex", contextWindow: 372_000 },
  { id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic", contextWindow: 1_000_000 },
];

describe("resolveModelRow", () => {
  it("a provider-qualified ref names exactly that row", () => {
    expect(resolveModelRow(ROWS, "openai-codex/gpt-5.6-terra")?.contextWindow).toBe(372_000);
    expect(resolveModelRow(ROWS, "openai/gpt-5.6-terra")?.contextWindow).toBe(1_050_000);
  });

  it("a bare id matching one row keeps today's behaviour", () => {
    expect(resolveModelRow(ROWS, "claude-opus-5")?.provider).toBe("anthropic");
  });

  it("a bare id matching several rows takes the serving provider's row, not the first", () => {
    // The incident shape: a codex-served session, bare id, two rows. First-in-
    // list is openai at 1,050,000; the session is on codex at 372,000.
    const row = resolveModelRow(ROWS, "gpt-5.6-terra", { servingProvider: "openai-codex" });
    expect(row?.provider).toBe("openai-codex");
    expect(row?.contextWindow).toBe(372_000);
  });

  it("a bare id matching several rows with no serving provider resolves to nothing", () => {
    // Enriching from the wrong service is worse than not enriching. The
    // caller shows the id as it is.
    expect(resolveModelRow(ROWS, "gpt-5.6-terra")).toBeNull();
    expect(resolveModelRow(ROWS, "gpt-5.6-terra", { servingProvider: null })).toBeNull();
  });

  it("a serving provider that matches none of the candidates does not pick one anyway", () => {
    expect(resolveModelRow(ROWS, "gpt-5.6-terra", { servingProvider: "anthropic" })).toBeNull();
  });

  it("matches on display name only when asked, and the same ambiguity rule applies", () => {
    expect(resolveModelRow(ROWS, "GPT-5.6 Terra")).toBeNull();
    expect(
      resolveModelRow(ROWS, "GPT-5.6 Terra", { matchName: true, servingProvider: "openai" })?.provider,
    ).toBe("openai");
    expect(resolveModelRow(ROWS, "GPT-5.6 Terra", { matchName: true })).toBeNull();
  });

  it("an unknown ref resolves to nothing", () => {
    expect(resolveModelRow(ROWS, "nope")).toBeNull();
    expect(resolveModelRow(ROWS, "")).toBeNull();
    expect(resolveModelRow(ROWS, null)).toBeNull();
  });
});
