import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

// Two surfaces, one vendor. `xiaomi` is the pay-as-you-go MiMo Open Platform
// (an `sk-` key, billed per token). `xiaomi-token-plan` is the Token Plan
// subscription (a `tp-` or `ttp-` key, billed from the plan's monthly Credits),
// which Xiaomi serves from its own regional hosts. The two keys are not
// interchangeable. Every model fact lives in the catalogue files
// (runtime/src/catalog/models/xiaomi*.jsonc); this file holds only the
// connection facts and reads the rows when asked.
export const XIAOMI_PROVIDER_ID = "xiaomi";
export const XIAOMI_TOKEN_PLAN_PROVIDER_ID = "xiaomi-token-plan";

// https://mimo.mi.com/docs/en-US/quick-start/summary/first-api-call
export const XIAOMI_BASE_URL = "https://api.xiaomimimo.com/v1";

// https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/quick-access: one host
// per region. The base URL "shall be subject to what is displayed on the Token
// Plan page", so a connection names its own; Singapore is the default.
export const XIAOMI_TOKEN_PLAN_BASE_URLS = {
  cn: "https://token-plan-cn.xiaomimimo.com/v1",
  sgp: "https://token-plan-sgp.xiaomimimo.com/v1",
  ams: "https://token-plan-ams.xiaomimimo.com/v1",
} as const;
export const XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL = XIAOMI_TOKEN_PLAN_BASE_URLS.sgp;

export function buildXiaomiProvider(): ModelProviderConfig {
  return {
    baseUrl: XIAOMI_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(XIAOMI_PROVIDER_ID),
  };
}

export function buildXiaomiTokenPlanProvider(): ModelProviderConfig {
  return {
    baseUrl: XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(XIAOMI_TOKEN_PLAN_PROVIDER_ID),
  };
}

/**
 * MiMo's thinking wire, a fact of the host rather than of any one model
 * (https://mimo.mi.com/docs/en-US/quick-start/usage-guide/text-generation/deep-thinking):
 *
 * - thinking is `thinking: {type: "enabled" | "disabled"}`, on by default, with
 *   no effort levels. pi's `deepseek` format sends exactly that: enabled when a
 *   thinking level is set, disabled for "off". Its default for an unknown host
 *   is OpenAI's reasoning_effort, which MiMo does not document, so "off" never
 *   reached it;
 * - no `reasoning_effort` is sent beside it;
 * - while thinking, an assistant turn that made tool calls "must completely
 *   pass back the `reasoning_content` field, otherwise the API will return a
 *   400 error", so pi replays it on every assistant message.
 */
const MIMO_THINKING_COMPAT = {
  thinkingFormat: "deepseek",
  supportsReasoningEffort: false,
  requiresReasoningContentOnAssistantMessages: true,
} as const;

export function applyMimoThinkingCompat(model: ProviderRuntimeModel): ProviderRuntimeModel {
  if (model.api !== "openai-completions") {
    return model;
  }
  const compat = model.compat as Record<string, unknown> | undefined;
  if (compat && Object.entries(MIMO_THINKING_COMPAT).every(([key, value]) => compat[key] === value)) {
    return model;
  }
  return { ...model, compat: { ...model.compat, ...MIMO_THINKING_COMPAT } } as ProviderRuntimeModel;
}
