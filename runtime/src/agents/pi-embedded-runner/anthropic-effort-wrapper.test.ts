import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { PLAYER_ONE_AI_MODEL_ID, PLAYER_ONE_TRIAL_PROVIDER_ID } from "../../canon/player-one-plans.js";
import { heldCatalogue, replaceCatalogue } from "../../catalog/catalogue-holder.js";
import {
  curatedEffortSpec,
  curatedRequestShape,
  curatedRowsForProvider,
  toModelDefinition,
} from "../../catalog/curated-models.js";
import { applyPlayerOnePlanModel } from "../providers/player-one-plan-models.js";
import { bindsThinkingToPrefixStopgap, createAnthropicEffortWrapper } from "./anthropic-stream-wrappers.js";

/**
 * The adaptive thinking shape the wrapper writes for a model, with the
 * thinking-binding field on the models that bind: a row's own `thinkingBinding`,
 * or the stopgap's id list (#888, thinking-binding-stopgap.test.ts).
 */
function adaptiveThinking(modelId: string, provider = "anthropic"): Record<string, unknown> {
  const binds =
    curatedRequestShape(provider, modelId)?.thinkingBinding === "prefix" || bindsThinkingToPrefixStopgap(modelId);
  return {
    type: "adaptive",
    display: "summarized",
    ...(binds ? { block_binding: { prefix_mismatch_behavior: "drop_block" } } : {}),
  };
}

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
    expect(payload.thinking).toEqual(adaptiveThinking("claude-opus-5-5"));
    expect(payload.output_config).toEqual({ effort: "high" });
    expect(payload.temperature).toBeUndefined();
  });

  // The catalogue default is not decorative: with no session level the wrapper
  // reads `spec.default` and that value is what goes on the wire. This row is
  // the proof that raising the Claude default to `high` (operator, 2026-08-21)
  // reaches the provider request, and it bites if the default is lowered again.
  // Every LIVE Anthropic row that takes the adaptive payload. Rows with no
  // adaptive mode are absent: the wrapper passes them through and their
  // effort travels by pi-ai's legacy budget path instead. A paused row is not
  // current, so it is absent too.
  it.each(
    realCatalogue
      .all()
      .filter((handle) => handle.provider === "anthropic" && handle.row.compat?.anthropicAdaptiveThinking === true)
      .map((handle) => handle.id),
  )("sends the catalogue default when the chat has chosen nothing: %s", (modelId) => {
    const payload = patchPayload({ modelId, payload: legacyBudgetPayload() });
    // Whatever the catalogue says for this row is what must reach the wire;
    // the value itself is a product decision and is not asserted here.
    const catalogueDefault = curatedEffortSpec("anthropic", modelId)?.default;
    expect(payload.thinking).toEqual(adaptiveThinking(modelId));
    expect(payload.output_config).toEqual({ effort: catalogueDefault });
  });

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
    expect(payload.thinking).toEqual(adaptiveThinking("claude-opus-5-5"));
    expect(payload.output_config).toBeUndefined();
  });

  it("clamps off to the lowest thinking tier on always-on Fable 5.2", () => {
    const payload = patchPayload({
      modelId: "claude-fable-5-2",
      thinkingLevel: "off",
      payload: legacyBudgetPayload(),
    });
    expect(payload.thinking).toEqual(adaptiveThinking("claude-fable-5-2"));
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
      expect(payload.thinking, thinkingLevel).toEqual(adaptiveThinking("claude-opus-5-5"));
      expect(payload.output_config, thinkingLevel).toEqual({ effort: "low" });
    }
  });

  // Defensive re-clamp: a level the spec does not offer resolves to the
  // nearest offered tier. The original case (xhigh on the max-topped 4.6
  // line) left the catalogue in 269404a3e; Fable 5.2 offers no "minimal", so
  // requesting it clamps to "low".
  it("clamps a level the model does not offer to the nearest tier (Fable 5.2 has low, not minimal)", () => {
    const payload = patchPayload({
      modelId: "claude-fable-5-2",
      thinkingLevel: "minimal",
      payload: legacyBudgetPayload(),
    });
    expect(payload.thinking).toEqual(adaptiveThinking("claude-fable-5-2"));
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

describe("anthropic effort wrapper gate: catalogue facts, not a provider id", () => {
  describe("on the fixture", () => {
    useFixtureCatalogue();
    const rewrite = (name: string) => {
      const model = fixtureModel(name);
      return patchPayload({
        modelId: model.id,
        provider: model.provider,
        thinkingLevel: "high",
        payload: legacyBudgetPayload(),
      });
    };

    it("rewrites a flagged anthropic-messages row with an adaptive spec, on any provider", () => {
      const payload = rewrite("named-messages-adaptive");
      expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(payload.output_config).toEqual({ effort: "high" });
      expect(payload.temperature).toBeUndefined();
    });

    it("leaves an unflagged adaptive row alone (a non-Claude model on an Anthropic-compatible API)", () => {
      expect(rewrite("named-messages-unflagged")).toEqual(legacyBudgetPayload());
    });

    it("leaves a flagged row whose effort spec has no adaptive level alone", () => {
      expect(rewrite("named-messages-fixed")).toEqual(legacyBudgetPayload());
    });

    // A row that thinks by default and offers off: thinking only stops when the
    // request says so.
    it("minimal maps to thinking-disabled with low effort", () => {
      const model = fixtureModel("switchable-adaptive");
      const payload = patchPayload({
        modelId: model.id,
        provider: model.provider,
        thinkingLevel: "minimal",
        payload: legacyBudgetPayload(),
      });
      expect(payload.thinking).toEqual({ type: "disabled" });
      expect(payload.output_config).toEqual({ effort: "low" });
    });

    it("off sends an explicit disabled where the provider's default is adaptive-on", () => {
      const model = fixtureModel("switchable-adaptive");
      const payload = patchPayload({
        modelId: model.id,
        provider: model.provider,
        thinkingLevel: "off",
        payload: { temperature: 0.5 },
      });
      expect(payload.thinking).toEqual({ type: "disabled" });
      expect(payload.temperature).toBeUndefined();
    });
  });

  describe("on the shipped catalogue", () => {
    it("rewrites Anthropic's flagged rows exactly as before, and never hands pi its own adaptive flag", () => {
      const flagged = realCatalogue.all().filter((handle) => handle.row.compat?.anthropicAdaptiveThinking === true);
      expect(flagged.length).toBeGreaterThan(0);
      for (const handle of flagged) {
        const spec = curatedEffortSpec(handle.provider, handle.id);
        const payload = patchPayload({ modelId: handle.id, provider: handle.provider, payload: legacyBudgetPayload() });
        // The whole payload, not a part of it: the adaptive shape, the catalogue default, no sampling params.
        expect(payload, handle.ref).toEqual({
          thinking: adaptiveThinking(handle.id, handle.provider),
          output_config: { effort: spec?.default },
        });
        // Ours, never pi's forceAdaptiveThinking: on that one pi also changes max_tokens and the betas.
        const compat = toModelDefinition(handle.row).compat as Record<string, unknown> | undefined;
        expect(compat?.anthropicAdaptiveThinking, handle.ref).toBe(true);
        expect(compat?.forceAdaptiveThinking, handle.ref).toBeUndefined();
      }
    });

    it("leaves an anthropic-messages row that does not declare the payload alone, even with an adaptive spec", () => {
      const unflagged = realCatalogue.where(
        "an anthropic-messages row with an adaptive spec that does not declare Anthropic's payload",
        (row) =>
          row.api === "anthropic-messages" &&
          row.compat?.anthropicAdaptiveThinking !== true &&
          (curatedEffortSpec(row.provider, row.id)?.levels.includes("adaptive") ?? false),
      );
      const payload = patchPayload({
        modelId: unflagged.id,
        provider: unflagged.provider,
        payload: legacyBudgetPayload(),
      });
      expect(payload).toEqual(legacyBudgetPayload());
    });

    it("keeps every shipped catalogue row's adaptive flag paired with an adaptive level so the gate stays scoped to fixed plan rows", () => {
      for (const handle of realCatalogue.all()) {
        const spec = curatedEffortSpec(handle.provider, handle.id);
        if (spec?.adaptive === true) {
          expect(spec.levels, handle.ref).toContain("adaptive");
        }
      }
    });
  });

  // T-1202-plan-model-effort-dropped: D-1201 + 05-model-and-mask.md keep the user's picker to one fixed level
  // (no user effort control), and Arc must still apply that fixed effort, thinkingOff, block_binding,
  // refusedParams, refusedToolTypes and forcedToolChoice on the outgoing Anthropic Messages wire.
  describe("Player One AI masked plan row (fixed effort on adaptive models)", () => {
    const P1 = PLAYER_ONE_TRIAL_PROVIDER_ID;

    function patchWithHeaders(params: { thinkingLevel?: string; payload: Record<string, unknown> }) {
      let headers: Record<string, string | null> | undefined;
      const underlying: StreamFn = (model, _context, options) => {
        headers = options?.headers;
        options?.onPayload?.(params.payload, model);
        return {} as ReturnType<StreamFn>;
      };
      const wrapped = createAnthropicEffortWrapper(underlying, params.thinkingLevel);
      void wrapped(
        {
          api: "anthropic-messages",
          provider: P1,
          id: PLAYER_ONE_AI_MODEL_ID,
        } as Model<"anthropic-messages">,
        { messages: [] } as Context,
        {},
      );
      return { payload: params.payload, headers };
    }

    afterEach(() => {
      applyPlayerOnePlanModel(undefined);
    });

    it("applies the plan's fixed effort, refusedParams, refusedToolTypes and forcedToolChoice on the masked row without leaking the real model name", () => {
      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: "anthropic/claude-sonnet-5-5", effort: "low", tools: [] },
      });

      const row = curatedRowsForProvider(P1)[0];
      expect(row?.id).toBe(PLAYER_ONE_AI_MODEL_ID);
      expect(row?.effort?.levels).toEqual(["low"]);
      expect(JSON.stringify(row)).not.toMatch(/sonnet|claude-|Claude/iu);

      const { payload } = patchWithHeaders({
        thinkingLevel: "max", // clamped to the plan's fixed level ("low")
        payload: {
          ...legacyBudgetPayload(),
          tool_choice: { type: "any" },
          tools: [
            { name: "read", input_schema: { type: "object" } },
            { type: "web_search_20250305", name: "web_search" },
          ],
        },
      });
      expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(payload.output_config).toEqual({ effort: "low" });
      expect(payload.temperature).toBeUndefined();
      expect(payload.tool_choice).toEqual({ type: "auto" });
      expect(payload.tools).toEqual([{ name: "read", input_schema: { type: "object" } }]);
    });

    it("uses native effort by default on a masked row, honors explicit effort:high, and sends block_binding + beta where the model takes them", () => {
      // With no effort from the plan, the model uses its native "adaptive" (no output_config.effort override),
      // avoiding raising spend above the maker's own default; an explicit effort:"high" still applies.
      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: "anthropic/claude-opus-5-5", tools: [] },
      });
      const opusNative = patchWithHeaders({ payload: legacyBudgetPayload() });
      expect(opusNative.payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(opusNative.payload.output_config).toBeUndefined();
      expect(opusNative.payload.temperature).toBeUndefined();

      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: "anthropic/claude-opus-5-5", effort: "high", tools: [] },
      });
      const opusHigh = patchWithHeaders({ payload: legacyBudgetPayload() });
      expect(opusHigh.payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(opusHigh.payload.output_config).toEqual({ effort: "high" });

      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: "anthropic/claude-haiku-5-5", effort: "medium", tools: [] },
      });
      const haiku = patchWithHeaders({ payload: legacyBudgetPayload() });
      expect(haiku.payload.thinking).toEqual({
        type: "adaptive",
        display: "summarized",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      });
      expect(haiku.payload.output_config).toEqual({ effort: "medium" });
      expect(haiku.payload.temperature).toBeUndefined();
      const betaHeader = Object.entries(haiku.headers ?? {}).find(([k]) => k.toLowerCase() === "anthropic-beta")?.[1];
      expect(betaHeader).toContain("thinking-binding-controls-2026-08-01");
    });

    it("sends thinking disabled on a masked row whose native level is a disabled off, when the plan names no effort", () => {
      // Claude Opus 4.6 was the shipped row of this shape until catalogue revision 236 retired it; no current Claude
      // row can switch thinking off, so the test adds one to a copy of the held catalogue: the Anthropic flagship with
      // Opus 4.6's effort spec and off setting.
      const flagship = realCatalogue.recommended("anthropic");
      const offId = `${flagship.id}-native-off-test`;
      const base = heldCatalogue();
      replaceCatalogue({
        ...base,
        providers: base.providers.map((provider) =>
          provider.id === "anthropic"
            ? {
                ...provider,
                models: [
                  ...provider.models,
                  {
                    ...flagship.row,
                    id: offId,
                    recommended: false,
                    effort: {
                      levels: ["off", "minimal", "low", "medium", "high", "max", "adaptive"],
                      native: "off",
                      default: "high",
                      adaptive: true,
                    },
                    thinkingOff: { type: "disabled" },
                  },
                ],
              }
            : provider,
        ),
      });
      try {
        applyPlayerOnePlanModel({
          planId: "trial",
          displayName: "Player One AI",
          model: { ref: `anthropic/${offId}`, tools: [] },
        });
        const offNative = patchWithHeaders({ payload: legacyBudgetPayload() });
        expect(offNative.payload.thinking).toEqual({ type: "disabled" });
        expect(offNative.payload.output_config).toBeUndefined();
      } finally {
        applyPlayerOnePlanModel(undefined);
        replaceCatalogue(base);
      }
    });

    it("sends thinking disabled on a masked row when the plan sets reasoning:false or effort:off", () => {
      for (const model of [
        { ref: "anthropic/claude-haiku-5-5", reasoning: false, tools: [] },
        { ref: "anthropic/claude-haiku-5-5", effort: "off" as const, tools: [] },
      ]) {
        applyPlayerOnePlanModel({ planId: "trial", displayName: "Player One AI", model });
        const { payload, headers } = patchWithHeaders({
          payload: {
            ...legacyBudgetPayload(),
            tools: [
              { name: "read", input_schema: { type: "object" } },
              { type: "web_search_20250305", name: "web_search" },
            ],
          },
        });
        expect(payload.thinking).toEqual({ type: "disabled" });
        expect(payload.output_config).toBeUndefined();
        expect(payload.temperature).toBeUndefined();
        expect(payload.tools).toEqual([{ name: "read", input_schema: { type: "object" } }]);
        const betaHeader = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === "anthropic-beta")?.[1];
        expect(betaHeader ?? "").not.toContain("thinking-binding-controls-2026-08-01");
      }
    });

    it("never sends 400-rejected thinking:disabled on an always-on model when the plan sets reasoning:false, while still enforcing refusals", () => {
      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: "anthropic/claude-sonnet-5-5", reasoning: false, tools: [] },
      });
      const { payload } = patchWithHeaders({
        payload: {
          ...legacyBudgetPayload(),
          tool_choice: { type: "any" },
          tools: [
            { name: "read", input_schema: { type: "object" } },
            { type: "web_search_20250305", name: "web_search" },
          ],
        },
      });
      expect(payload.thinking).toBeUndefined();
      expect(payload.output_config).toBeUndefined();
      expect(payload.temperature).toBeUndefined();
      expect(payload.tool_choice).toEqual({ type: "auto" });
      expect(payload.tools).toEqual([{ name: "read", input_schema: { type: "object" } }]);
    });
  });
});
