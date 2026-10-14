import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

// Volcengine Ark, two surfaces on one Ark API key. `volcengine-plan` is the
// Coding Plan (billed from the plan's quota), whose rows are the curated
// catalogue's volcengine-plan rows. `volcengine` is per-token Ark, which has no
// rows until the catalogue can carry its CNY prices (operator ruling,
// 2026-09-24), so it serves nothing for now.
export const VOLCENGINE_PROVIDER_ID = "volcengine";
export const VOLCENGINE_PLAN_PROVIDER_ID = "volcengine-plan";

// https://www.volcengine.com/docs/82379/1928261: the plan's OpenAI-compatible
// endpoint. "/api/v3" would not draw on the plan's quota and is billed
// separately.
export const VOLCENGINE_PLAN_BASE_URL = "https://ark.cn-beijing.volces.com/api/coding/v3";

export function buildDoubaoCodingProvider(): ModelProviderConfig {
  return {
    baseUrl: VOLCENGINE_PLAN_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(VOLCENGINE_PLAN_PROVIDER_ID),
  };
}

/**
 * Ark's Chat API wire shape, a fact of the host rather than of any one model
 * (https://www.volcengine.com/docs/82379/1494384 and 1449737):
 *
 * - thinking is `thinking: {type: "enabled" | "disabled"}`, which pi's
 *   `deepseek` format sends: enabled when a thinking level is set, disabled for
 *   "off". Ark's reasoning_effort is not sent, because its levels differ per
 *   model;
 * - the answer cap is `max_tokens` (the per-model "最大回答" length), because
 *   `max_completion_tokens` is documented only in [1, 65536];
 * - the reasoning content of a tool round is passed back on later turns, as
 *   Ark's deep-thinking guide does;
 * - `stream_options.include_usage` is documented, so a streamed turn records
 *   its tokens.
 */
const ARK_COMPAT = {
  thinkingFormat: "deepseek",
  supportsReasoningEffort: false,
  maxTokensField: "max_tokens",
  requiresReasoningContentOnAssistantMessages: true,
  supportsUsageInStreaming: true,
} as const;

export function applyArkCompat(model: ProviderRuntimeModel): ProviderRuntimeModel {
  if (model.api !== "openai-completions") {
    return model;
  }
  const compat = model.compat as Record<string, unknown> | undefined;
  if (compat && Object.entries(ARK_COMPAT).every(([key, value]) => compat[key] === value)) {
    return model;
  }
  return { ...model, compat: { ...model.compat, ...ARK_COMPAT } } as ProviderRuntimeModel;
}
