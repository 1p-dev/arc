import type { ModelDefinitionConfig } from "../config/types.models.js";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";

export const DEEPSEEK_MODEL_CATALOG: ModelDefinitionConfig[] = [
  // DeepSeek V4.1 Flash, released 2026-09-10, served on DeepSeek's own API
  // under the rolling `deepseek-flash` alias (their naming, not a truncation).
  // Facts are from api-docs.deepseek.com: 1M context, 384K max output, native
  // multimodal input, thinking and tool use. Cost is the STANDARD (peak) rate;
  // DeepSeek bills off-peak hours at 50% of these figures, which the flat cost
  // shape cannot express, so the row carries the rate that always applies.
  //
  // The V3-era aliases deepseek-chat and deepseek-reasoner were removed on
  // 2026-09-11 (operator decision). They carried a zero-cost placeholder and
  // 131K windows, and DeepSeek's pricing page lists only deepseek-flash and
  // deepseek-v4-pro as current. A config still pinned to either is on a dead
  // id; deepseek-v4-pro is served on this API too and is not curated here yet.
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
];

export function buildDeepSeekModelDefinition(model: (typeof DEEPSEEK_MODEL_CATALOG)[number]): ModelDefinitionConfig {
  return {
    ...model,
    api: "openai-completions",
  };
}
