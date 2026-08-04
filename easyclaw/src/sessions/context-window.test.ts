import { describe, expect, it } from "vitest";
import {
  contextWindowTokens,
  describeContextWindow,
  providerReportedWindowFromOverflow,
  resolveContextWindow,
} from "./context-window.js";
import type { ModelRef } from "./thread-size.js";

const SONNET_5: ModelRef = { provider: "anthropic", model: "claude-sonnet-5" };
const HAIKU_4_5: ModelRef = { provider: "anthropic", model: "claude-haiku-4-5-20251001" };

describe("resolveContextWindow", () => {
  it("prefers what the provider enforced over what the catalogue believes", () => {
    const window = resolveContextWindow({
      target: HAIKU_4_5,
      providerReported: { limitTokens: 200_000, reportedBy: HAIKU_4_5 },
      resolvedTokens: 180_000,
    });
    expect(window).toEqual({ kind: "known", tokens: 200_000, source: "provider_reported" });
  });

  it("falls back to the resolved value when no rejection has been seen", () => {
    const window = resolveContextWindow({ target: SONNET_5, resolvedTokens: 1_000_000 });
    expect(window).toEqual({ kind: "known", tokens: 1_000_000, source: "resolved" });
    expect(contextWindowTokens(window)).toBe(1_000_000);
  });

  it("ignores a limit reported by a different model", () => {
    // Windows are per model: Haiku 4.5 serves 200k where Sonnet 5 serves 1M on
    // the same provider. Applying one model's refusal to another would repeat
    // the cross-model reuse bug in a new place.
    const window = resolveContextWindow({
      target: SONNET_5,
      providerReported: { limitTokens: 200_000, reportedBy: HAIKU_4_5 },
      resolvedTokens: 1_000_000,
    });
    expect(window).toEqual({ kind: "known", tokens: 1_000_000, source: "resolved" });
  });

  it("ignores a limit reported by a different provider for the same model id", () => {
    const window = resolveContextWindow({
      target: { provider: "anthropic", model: "claude-sonnet-5" },
      providerReported: {
        limitTokens: 123_456,
        reportedBy: { provider: "bedrock", model: "claude-sonnet-5" },
      },
      resolvedTokens: 1_000_000,
    });
    expect(window).toMatchObject({ source: "resolved" });
  });

  it("is unknown rather than zero when nothing has populated", () => {
    // A zero window would refuse every model on first touch; the caches
    // populate lazily, so absence must stay lenient.
    for (const resolvedTokens of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const window = resolveContextWindow({ target: SONNET_5, resolvedTokens });
      expect(window, String(resolvedTokens)).toEqual({ kind: "unknown" });
      expect(contextWindowTokens(window)).toBeUndefined();
    }
  });

  it("does not accept a nonsense provider-reported limit", () => {
    const window = resolveContextWindow({
      target: SONNET_5,
      providerReported: { limitTokens: 0, reportedBy: SONNET_5 },
      resolvedTokens: 1_000_000,
    });
    expect(window).toMatchObject({ tokens: 1_000_000, source: "resolved" });
  });
});

describe("providerReportedWindowFromOverflow", () => {
  it("promotes an exact verdict's stated maximum", () => {
    // Anthropic's shape: "prompt is too long: 277403 tokens > 200000 maximum".
    expect(
      providerReportedWindowFromOverflow({
        verdict: { limitTokens: 200_000 },
        reportedBy: HAIKU_4_5,
      }),
    ).toEqual({ limitTokens: 200_000, reportedBy: HAIKU_4_5 });
  });

  it("returns nothing for a heuristic verdict that carried no number", () => {
    // Most verdicts are heuristic. Inventing a window from an unvalidated
    // shape is how a wrong limit becomes durable.
    expect(
      providerReportedWindowFromOverflow({ verdict: {}, reportedBy: HAIKU_4_5 }),
    ).toBeUndefined();
    expect(
      providerReportedWindowFromOverflow({
        verdict: { limitTokens: Number.NaN },
        reportedBy: HAIKU_4_5,
      }),
    ).toBeUndefined();
  });

  it("round-trips a verdict into the resolver", () => {
    const reported = providerReportedWindowFromOverflow({
      verdict: { limitTokens: 200_000 },
      reportedBy: HAIKU_4_5,
    });
    expect(
      resolveContextWindow({ target: HAIKU_4_5, providerReported: reported, resolvedTokens: 999 }),
    ).toEqual({ kind: "known", tokens: 200_000, source: "provider_reported" });
  });
});

describe("describeContextWindow", () => {
  it("describes both outcomes compactly", () => {
    expect(
      describeContextWindow(resolveContextWindow({ target: SONNET_5, resolvedTokens: 1_000_000 })),
    ).toBe("1000000 tokens (resolved)");
    expect(describeContextWindow(resolveContextWindow({ target: SONNET_5 }))).toBe("unknown");
  });
});
