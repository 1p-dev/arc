// Reasoning effort on the OpenAI-shaped APIs, driven by the catalogue.
//
// pi sends effort in its own vocabulary: `reasoning_effort` on Chat
// Completions and `reasoning.effort` on Responses, with Player One's "adaptive"
// mapped to "medium" and "max" clamped to "xhigh" (mapThinkingLevel), and
// "off" sent as no control at all. A provider whose models take a narrow
// native set (one takes only "max", another no effort value at all) cannot be
// served honestly that way. This wrapper writes the row's own level instead,
// read from the row's effort spec, so the level on the wire is always one the
// row lists:
//
//   Chat Completions: reasoning_effort = the level; nothing for "adaptive"
//                     (the model thinks at its own depth) or "off".
//   Responses:        reasoning.effort = the level, "none" for "off" (a row
//                     lists off only where the API takes "none"); nothing for
//                     "adaptive".
//
// It is opt-in: a provider plugin applies it from its stream hook
// (plugin-sdk/provider-stream), because other providers' rows were written for
// pi's own mapping or have wrappers of their own. A model with no catalogue row,
// and every other API, is sent unchanged.

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { clampEffortLevel, curatedEffortSpec, type EffortLevel } from "../../catalog/curated-models.js";
import { streamSimple } from "../pi-api-registry.js";
import { resolveEffectiveModelIdentity } from "../providers/router-feature-carry.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

function withoutEffort(reasoning: Record<string, unknown>): Record<string, unknown> | undefined {
  const { effort: _effort, ...rest } = reasoning;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function createCatalogueReasoningEffortWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel: ThinkLevel | undefined,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.api !== "openai-completions" && model.api !== "openai-responses") {
      return underlying(model, context, options);
    }
    let spec = curatedEffortSpec(model.provider ?? "", model.id ?? "");
    if (!spec) {
      const identity = resolveEffectiveModelIdentity({
        provider: model.provider ?? "",
        modelId: model.id ?? "",
      });
      if (identity.isDelegated && identity.routerCapabilities?.thinking !== "dropped") {
        spec = curatedEffortSpec(identity.effectiveProvider, identity.effectiveModelId);
      }
    }
    if (!spec) {
      return underlying(model, context, options);
    }
    const level = clampEffortLevel((thinkingLevel ?? spec.default) as EffortLevel, spec);

    if (model.api === "openai-completions") {
      return streamWithPayloadPatch(underlying, model, context, options, (payload) => {
        if (level === "adaptive" || level === "off") {
          delete payload.reasoning_effort;
          return;
        }
        payload.reasoning_effort = level;
      });
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payload) => {
      const existing =
        payload.reasoning && typeof payload.reasoning === "object" && !Array.isArray(payload.reasoning)
          ? (payload.reasoning as Record<string, unknown>)
          : {};
      if (level === "adaptive") {
        const rest = withoutEffort(existing);
        if (rest) {
          payload.reasoning = rest;
        } else {
          delete payload.reasoning;
        }
        return;
      }
      payload.reasoning = { ...existing, effort: level === "off" ? "none" : level };
    });
  };
}
