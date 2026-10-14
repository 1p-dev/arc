import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

// Two surfaces of Alibaba Cloud Model Studio, with keys that are "not
// interchangeable". `modelstudio` is the Coding Plan (an `sk-sp-` key, billed
// from the plan); `modelstudio-api` is pay as you go on the International
// (Singapore) deployment (a general `sk-` key, billed per token). Every model
// fact lives in the catalogue files (runtime/src/catalog/models/modelstudio*.jsonc);
// this file holds only the connection facts and reads the rows when asked.
export const MODELSTUDIO_PROVIDER_ID = "modelstudio";
export const MODELSTUDIO_API_PROVIDER_ID = "modelstudio-api";

// https://www.alibabacloud.com/help/en/model-studio/coding-plan: the plan's
// OpenAI-compatible endpoints.
export const MODELSTUDIO_CODING_PLAN_BASE_URLS = {
  intl: "https://coding-intl.dashscope.aliyuncs.com/v1",
  cn: "https://coding.dashscope.aliyuncs.com/v1",
} as const;
export const MODELSTUDIO_CODING_PLAN_DEFAULT_BASE_URL = MODELSTUDIO_CODING_PLAN_BASE_URLS.intl;

// https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions:
// the International (Singapore) pay-as-you-go endpoint, whose prices the
// modelstudio-api rows carry.
export const MODELSTUDIO_API_BASE_URL = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";

export function buildModelStudioProvider(): ModelProviderConfig {
  return {
    baseUrl: MODELSTUDIO_CODING_PLAN_DEFAULT_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(MODELSTUDIO_PROVIDER_ID),
  };
}

export function buildModelStudioApiProvider(): ModelProviderConfig {
  return {
    baseUrl: MODELSTUDIO_API_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(MODELSTUDIO_API_PROVIDER_ID),
  };
}

/**
 * DashScope's wire shape, a fact of the host rather than of any one model:
 *
 * - thinking is the top-level `enable_thinking` boolean
 *   (https://www.alibabacloud.com/help/en/model-studio/deep-thinking), which
 *   pi's `qwen` format sends: true when a thinking level is set, false for
 *   "off";
 * - "When using qwen3.8-max/qwen3.8-flash, preserve_thinking defaults to true.
 *   You must send back all historical reasoning_content", so pi replays it on
 *   every assistant message;
 * - `stream_options.include_usage` is documented ("Specifies whether to include
 *   token consumption information in the last data chunk of the response"), so
 *   a streamed turn records its tokens and cost
 *   (https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions).
 */
const DASHSCOPE_COMPAT = {
  thinkingFormat: "qwen",
  requiresReasoningContentOnAssistantMessages: true,
  supportsUsageInStreaming: true,
} as const;

export function applyDashScopeCompat(model: ProviderRuntimeModel): ProviderRuntimeModel {
  if (model.api !== "openai-completions") {
    return model;
  }
  const compat = model.compat as Record<string, unknown> | undefined;
  if (compat && Object.entries(DASHSCOPE_COMPAT).every(([key, value]) => compat[key] === value)) {
    return model;
  }
  return { ...model, compat: { ...model.compat, ...DASHSCOPE_COMPAT } } as ProviderRuntimeModel;
}
