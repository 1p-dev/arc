import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { curatedEffortSpec } from "../../catalog/curated-models.js";
import { createAnthropicEffortWrapper } from "./anthropic-stream-wrappers.js";

/**
 * Run the wrapper against a payload the way pi-ai does: the underlying stream
 * fn invokes options.onPayload with the wire payload right before send; the
 * wrapper patches it in place.
 */
function patchPayload(params: {
  modelId: string;
  provider?: string;
  api?: string;
  thinkingLevel?: string;
  payload: Record<string, unknown>;
}): Record<string, unknown> {
  const underlying: StreamFn = (model, _context, options) => {
    options?.onPayload?.(params.payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const wrapped = createAnthropicEffortWrapper(underlying, params.thinkingLevel);
  void wrapped(
    {
      api: params.api ?? "anthropic-messages",
      provider: params.provider ?? "anthropic",
      id: params.modelId,
    } as Model<"anthropic-messages">,
    { messages: [] } as Context,
    {},
  );
  return params.payload;
}

// The legacy shape pi-ai sends for post-4.6 models (which they 400-reject).
const legacyBudgetPayload = () => ({
  thinking: { type: "enabled", budget_tokens: 16384 },
  temperature: 0.7,
});

describe("anthropic effort wrapper", () => {
  it("rewrites the legacy budget shape to adaptive + effort on Opus 5.5", () => {
    const payload = patchPayload({
      modelId: "claude-opus-5-5",
      thinkingLevel: "high",
      payload: legacyBudgetPayload(),
    });
    expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(payload.output_config).toEqual({ effort: "high" });
    expect(payload.temperature).toBeUndefined();
  });

  // The catalogue default is not decorative: with no session level the wrapper
  // reads `spec.default` and that value is what goes on the wire. This row is
  // the proof that raising the Claude default to `high` (operator, 2026-08-21)
  // reaches the provider request, and it bites if the default is lowered again.
  // Every LIVE Claude row with an adaptive spec. Haiku 4.5 is deliberately
  // absent: it has no adaptive mode, so the wrapper passes it through and its
  // effort travels by pi-ai's legacy budget path instead. claude-sonnet-4-6 is
  // absent because it is parked in DISABLED and is not in CURATED at all.
  it.each(["claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5"])(
    "sends the catalogue default when the chat has chosen nothing: %s",
    (modelId) => {
      const payload = patchPayload({ modelId, payload: legacyBudgetPayload() });
      // Whatever the catalogue says for this row is what must reach the wire;
      // the value itself is a product decision and is not asserted here.
      const catalogueDefault = curatedEffortSpec("anthropic", modelId)?.default;
      expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(payload.output_config).toEqual({ effort: catalogueDefault });
    },
  );

  it("sends the native max tier", () => {
    const payload = patchPayload({
      modelId: "claude-opus-5-5",
      thinkingLevel: "max",
      payload: legacyBudgetPayload(),
    });
    expect(payload.output_config).toEqual({ effort: "max" });
  });

  it("adaptive omits the effort override entirely", () => {
    const payload = patchPayload({
      modelId: "claude-opus-5-5",
      thinkingLevel: "adaptive",
      payload: legacyBudgetPayload(),
    });
    expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(payload.output_config).toBeUndefined();
  });

  it("minimal maps to thinking-disabled with low effort", () => {
    const payload = patchPayload({
      modelId: "claude-sonnet-5",
      thinkingLevel: "minimal",
      payload: legacyBudgetPayload(),
    });
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.output_config).toEqual({ effort: "low" });
  });

  it("off sends an explicit disabled on Sonnet 5 (provider default is adaptive-on)", () => {
    const payload = patchPayload({
      modelId: "claude-sonnet-5",
      thinkingLevel: "off",
      payload: { temperature: 0.5 },
    });
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.temperature).toBeUndefined();
  });

  it("clamps off to the lowest thinking tier on always-on Fable 5.1", () => {
    const payload = patchPayload({
      modelId: "claude-fable-5-1",
      thinkingLevel: "off",
      payload: legacyBudgetPayload(),
    });
    expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(payload.output_config).toEqual({ effort: "low" });
  });

  // Opus 5.5 400s on {type:"disabled"} while Opus 5 accepts it. Its id also
  // starts with "claude-opus-5-", so a lookup that fell through to the Opus 5
  // row by prefix would send exactly the request 5.5 rejects.
  it("never sends thinking-disabled to always-on Opus 5.5", () => {
    for (const thinkingLevel of ["off", "minimal"]) {
      const payload = patchPayload({
        modelId: "claude-opus-5-5",
        thinkingLevel,
        payload: legacyBudgetPayload(),
      });
      expect(payload.thinking, thinkingLevel).toEqual({ type: "adaptive", display: "summarized" });
      expect(payload.output_config, thinkingLevel).toEqual({ effort: "low" });
    }
  });

  // Defensive re-clamp: a level the spec does not offer resolves to the
  // nearest offered tier. The original case (xhigh on the max-topped 4.6
  // line) left the catalogue in 269404a3e; Fable 5.1 offers no "minimal", so
  // requesting it clamps to "low".
  it("clamps a level the model does not offer to the nearest tier (Fable 5.1 has low, not minimal)", () => {
    const payload = patchPayload({
      modelId: "claude-fable-5-1",
      thinkingLevel: "minimal",
      payload: legacyBudgetPayload(),
    });
    expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(payload.output_config).toEqual({ effort: "low" });
  });

  it("resolves dated snapshot ids to their catalogue row", () => {
    const payload = patchPayload({
      modelId: "claude-opus-5-5-20260922",
      thinkingLevel: "xhigh",
      payload: legacyBudgetPayload(),
    });
    expect(payload.output_config).toEqual({ effort: "xhigh" });
  });

  it("leaves Haiku's legacy budget path untouched", () => {
    const original = { thinking: { type: "enabled", budget_tokens: 2048 }, temperature: 0.4 };
    const payload = patchPayload({
      modelId: "claude-haiku-4-5-20251001",
      thinkingLevel: "low",
      payload: { ...original, thinking: { ...original.thinking } },
    });
    expect(payload.thinking).toEqual(original.thinking);
    expect(payload.temperature).toBe(0.4);
  });

  it("leaves uncurated ids and other providers untouched", () => {
    const uncurated = patchPayload({
      modelId: "claude-mystery-9",
      thinkingLevel: "high",
      payload: legacyBudgetPayload(),
    });
    expect(uncurated.thinking).toEqual({ type: "enabled", budget_tokens: 16384 });
    const bedrock = patchPayload({
      modelId: "claude-opus-4-8",
      provider: "amazon-bedrock",
      thinkingLevel: "high",
      payload: legacyBudgetPayload(),
    });
    expect(bedrock.thinking).toEqual({ type: "enabled", budget_tokens: 16384 });
  });
});
