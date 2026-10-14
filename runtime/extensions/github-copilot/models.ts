import type { ProviderRuntimeModel } from "player-one/plugin-sdk/core";

export const PROVIDER_ID = "github-copilot";

/**
 * Copilot's Chat Completions endpoint, as the provider path has always spoken
 * to it (pi-ai's bundled Copilot registry): no `store`, no developer role and
 * no `reasoning_effort`. pi's own compat detection does not know this host, so
 * it would send all three to every catalogue row on Chat Completions. A fact
 * of the host, not of a model, so it holds for whatever rows the catalogue
 * carries; the Anthropic Messages and Responses rows are left as they are.
 */
export function applyCopilotCompletionsCompat(model: ProviderRuntimeModel): ProviderRuntimeModel | undefined {
  if (model.api !== "openai-completions") {
    return undefined;
  }
  return {
    ...model,
    compat: {
      ...model.compat,
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
    },
  } as ProviderRuntimeModel;
}
