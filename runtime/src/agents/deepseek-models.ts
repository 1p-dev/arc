import type { ModelDefinitionConfig } from "../config/types.models.js";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";

// TODO: fill in actual DeepSeek API pricing
// https://api-docs.deepseek.com/quick_start/pricing
const DEEPSEEK_DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export const DEEPSEEK_MODEL_CATALOG: ModelDefinitionConfig[] = [
  // DeepSeek V4.1 Flash, released 2026-09-10, served on DeepSeek's own API
  // under the rolling `deepseek-flash` alias (their naming, not a truncation).
  // Facts are from api-docs.deepseek.com: 1M context, 384K max output, native
  // multimodal input, thinking and tool use. Cost is the STANDARD (peak) rate;
  // DeepSeek bills off-peak hours at 50% of these figures, which the flat cost
  // shape cannot express, so the row carries the rate that always applies.
  // Note the two rows below still carry the zero-cost placeholder and V3-era
  // windows, and DeepSeek's pricing page now lists only deepseek-flash and
  // deepseek-v4-pro as current: the legacy aliases need their own check.
  {
    id: "deepseek-flash",
    name: "DeepSeek V4.1 Flash",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_048_576,
    maxTokens: 393_216,
    cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
    compat: { supportsUsageInStreaming: true },
  },
  {
    id: "deepseek-chat",
    name: "DeepSeek Chat",
    reasoning: false,
    input: ["text"],
    contextWindow: 131072,
    maxTokens: 8192,
    cost: DEEPSEEK_DEFAULT_COST,
    compat: { supportsUsageInStreaming: true },
  },
  {
    id: "deepseek-reasoner",
    name: "DeepSeek Reasoner",
    reasoning: true,
    input: ["text"],
    contextWindow: 131072,
    maxTokens: 65536,
    cost: DEEPSEEK_DEFAULT_COST,
    compat: { supportsUsageInStreaming: true },
  },
];

export function buildDeepSeekModelDefinition(model: (typeof DEEPSEEK_MODEL_CATALOG)[number]): ModelDefinitionConfig {
  return {
    ...model,
    api: "openai-completions",
  };
}
