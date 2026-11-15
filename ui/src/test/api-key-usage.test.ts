import { describe, expect, it } from "vitest";
import { globSync, readFileSync } from "node:fs";
import { normaliseApiKeyUsage } from "@/lib/api-key-usage";

/**
 * Per-key spend through the LLM endpoints (#427). The runtime records it; these
 * cover the UI seam, where a renamed or missing field would silently render as
 * "nothing spent" rather than failing loudly.
 */

const PAYLOAD = {
  startMs: 1_700_000_000_000,
  endMs: 1_700_086_399_999,
  keys: [
    {
      id: "ak_1",
      name: "Partner app",
      keyPrefix: "ek_abc",
      revokedAt: null,
      useCount: 9,
      totals: {
        calls: 3,
        inputTokens: 30,
        outputTokens: 15,
        cacheReadTokens: 6,
        cacheWriteTokens: 3,
        totalTokens: 54,
        costUsd: 1.5,
      },
      byModel: [{ model: "openai/gpt-5", calls: 3, totalTokens: 54, costUsd: 1.5 }],
      byDay: [{ day: "2026-08-18", calls: 3, totalTokens: 54, costUsd: 1.5 }],
    },
  ],
};

describe("normaliseApiKeyUsage", () => {
  it("carries spend through unchanged", () => {
    const result = normaliseApiKeyUsage(PAYLOAD);

    expect(result.keys).toHaveLength(1);
    expect(result.keys[0]).toMatchObject({
      id: "ak_1",
      name: "Partner app",
      useCount: 9,
      totals: { calls: 3, totalTokens: 54, costUsd: 1.5 },
    });
    expect(result.keys[0].byModel[0]).toMatchObject({ model: "openai/gpt-5", costUsd: 1.5 });
    expect(result.keys[0].byDay[0]).toMatchObject({ day: "2026-08-18", calls: 3 });
  });

  it("keeps requests and billed calls as separate figures", () => {
    // The two deliberately disagree: useCount counts authenticated attempts,
    // totals.calls counts calls that billed. Collapsing them would hide it.
    const result = normaliseApiKeyUsage(PAYLOAD);
    expect(result.keys[0].useCount).toBe(9);
    expect(result.keys[0].totals.calls).toBe(3);
  });

  it("survives a malformed or empty payload instead of throwing at the seam", () => {
    for (const bad of [null, undefined, {}, { keys: null }, { keys: "nope" }]) {
      expect(normaliseApiKeyUsage(bad).keys).toEqual([]);
    }
  });

  it("coerces missing and negative counters to zero", () => {
    const result = normaliseApiKeyUsage({
      keys: [{ id: "ak_x", name: "Sparse", totals: { calls: -4, costUsd: "free" } }],
    });

    expect(result.keys[0].totals).toEqual({
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    });
  });

  it("drops a row with no key id but keeps one that merely lost its name", () => {
    const result = normaliseApiKeyUsage({
      keys: [
        { name: "orphan with no id", totals: { calls: 1 } },
        { id: "ak_kept", totals: { calls: 1 } },
      ],
    });

    expect(result.keys.map((k) => k.id)).toEqual(["ak_kept"]);
    expect(result.keys[0].name).toBe("(unnamed key)");
  });
});

describe("the surfaces that show per-key spend", () => {
  // The page and the parts beside it (its rows live in pages/api-keys/).
  const apiKeys = ["src/pages/ApiKeys.tsx", ...globSync("src/pages/api-keys/*.tsx")]
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  const usage = readFileSync("src/pages/Usage.tsx", "utf8");

  it("puts spend beside the key on the API keys page", () => {
    // Wiring only. What the row actually renders is covered by the render test
    // in admin-api-keys-spend.test.tsx, which survives a relayout; asserting
    // the visible copy here did not, when the table became flat rows.
    expect(apiKeys).toContain("useApiKeyUsage");
    expect(apiKeys).toContain("SPEND_WINDOW_DAYS");
  });

  it("renames the bare counter to Requests and explains the gap", () => {
    // "Uses" next to a spend figure reads as "billed calls" and is not.
    expect(apiKeys).toContain("Requests");
    expect(apiKeys).toContain("REQUESTS_HINT");
    expect(apiKeys).not.toMatch(/>\s*Uses\s*</);
  });

  it("gives external keys their own section on Usage, not a line in the totals", () => {
    expect(usage).toContain("useApiKeyUsage");
    expect(usage).toContain("External API keys");
    // Session-based totals must not absorb endpoint spend.
    expect(usage).toContain("Counted separately");
  });

  it("keeps one set of token and cost formatters for both pages", () => {
    for (const page of [apiKeys, usage]) {
      expect(page).toContain('from "@/lib/format-usage"');
    }
    expect(usage).not.toMatch(/function formatCost/);
  });
});

describe("formatCost", () => {
  it("never renders a real spend as a row of zeros", async () => {
    const { formatCost } = await import("@/lib/format-usage");
    // A single cheap proxy call costs about this much; "$0.0000" beside a
    // non-zero call count reads as free or broken.
    expect(formatCost(0.0000349)).toBe("<$0.0001");
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.0349)).toBe("$0.03");
    expect(formatCost(0.005)).toBe("$0.0050");
  });
});
