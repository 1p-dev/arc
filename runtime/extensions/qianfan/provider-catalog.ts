import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

// Baidu Qianfan, two surfaces with separate keys. `qianfan-token-plan` is the
// Token Plan Personal (its dedicated key, billed from the plan), whose rows are
// the curated catalogue's qianfan-token-plan rows. `qianfan` is per-token
// Qianfan, which has no rows until the catalogue can carry its CNY prices
// (operator ruling, 2026-09-24), so it serves nothing for now.
export const QIANFAN_PROVIDER_ID = "qianfan";
export const QIANFAN_TOKEN_PLAN_PROVIDER_ID = "qianfan-token-plan";

export const QIANFAN_BASE_URL = "https://qianfan.baidubce.com/v2";
// https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6: the plan's own
// OpenAI-compatible base URL, "与千帆上常规服务不同" (unlike Qianfan's usual one).
export const QIANFAN_TOKEN_PLAN_BASE_URL = "https://qianfan.baidubce.com/v2/tokenplan/personal";

export function buildQianfanProvider(): ModelProviderConfig {
  return {
    baseUrl: QIANFAN_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(QIANFAN_PROVIDER_ID),
  };
}

export function buildQianfanTokenPlanProvider(): ModelProviderConfig {
  return {
    baseUrl: QIANFAN_TOKEN_PLAN_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(QIANFAN_TOKEN_PLAN_PROVIDER_ID),
  };
}

/**
 * Qianfan documents no current thinking control for the plan's models, so no
 * reasoning parameter is sent: pi's default for an unknown host would add
 * OpenAI's reasoning_effort, which Qianfan documents only for the older
 * DeepSeek ids. Each row thinks as Qianfan serves it.
 */
export function applyQianfanCompat(model: ProviderRuntimeModel): ProviderRuntimeModel {
  if (model.api !== "openai-completions") {
    return model;
  }
  const compat = model.compat as Record<string, unknown> | undefined;
  if (compat?.supportsReasoningEffort === false) {
    return model;
  }
  return { ...model, compat: { ...model.compat, supportsReasoningEffort: false } } as ProviderRuntimeModel;
}
