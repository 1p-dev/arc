import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  clampEffortLevel,
  curatedEffortSpec,
  type EffortLevel,
} from "../../catalog/curated-models.js";
import { streamSimple } from "../pi-api-registry.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

/**
 * Inject `tool_stream=true` so tool-call deltas stream in real time.
 * Providers can disable this by setting `params.tool_stream=false`.
 */
export function createToolStreamWrapper(
  baseStreamFn: StreamFn | undefined,
  enabled: boolean,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (!enabled) {
      return underlying(model, context, options);
    }

    const originalOnPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object") {
          (payload as Record<string, unknown>).tool_stream = true;
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

export const createZaiToolStreamWrapper = createToolStreamWrapper;

/**
 * Send Z.AI's top-level `reasoning_effort` for the GLM models that support it
 * (GLM-5.2 and above; enum max|xhigh|high|medium|low|minimal|none, provider
 * default max, effective tiers skip/high/max — see
 * planning/models/effort-control-research.md). pi-ai treats zai as binary
 * `enable_thinking` only, so the high-vs-max distinction was unreachable.
 * Binary GLMs (5/5.1/5-turbo/4.7) pass through untouched; "off" stays with
 * pi's enable_thinking=false; "adaptive" omits the param (provider
 * auto-decides at its max default).
 */
export function createZaiEffortWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel: string | undefined,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.api !== "openai-completions" || model.provider !== "zai") {
      return underlying(model, context, options);
    }
    const spec = curatedEffortSpec("zai", String(model.id ?? ""));
    if (!spec || spec.binary) {
      return underlying(model, context, options);
    }
    const level = clampEffortLevel((thinkingLevel ?? spec.default) as EffortLevel, spec);

    return streamWithPayloadPatch(underlying, model, context, options, (payloadObj) => {
      if (level === "adaptive" || level === "off") {
        delete payloadObj.reasoning_effort;
        return;
      }
      payloadObj.reasoning_effort = level;
    });
  };
}
