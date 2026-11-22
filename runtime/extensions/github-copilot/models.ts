import type { ProviderRuntimeModel } from "player-one/plugin-sdk/core";
import { COPILOT_REQUEST_HEADERS } from "player-one/plugin-sdk/provider-github-copilot";

export const PROVIDER_ID = "github-copilot";

/**
 * What every request to Copilot's API carries, whatever row it serves:
 *
 * - The integration it names (`COPILOT_REQUEST_HEADERS`). Without it the host refuses a fine-grained token (probed
 *   22 Nov 2026), and the row's own headers stay underneath.
 * - On Chat Completions, as the provider path has always spoken to it (pi-ai's bundled Copilot registry): no `store`,
 *   no developer role and no `reasoning_effort`. pi's own compat detection does not know this host, so it would send
 *   all three to every catalogue row on Chat Completions. The Anthropic Messages and Responses rows keep their compat.
 */
export function applyCopilotRequestFacts(model: ProviderRuntimeModel): ProviderRuntimeModel {
  const headers = { ...model.headers, ...COPILOT_REQUEST_HEADERS };
  if (model.api !== "openai-completions") {
    return { ...model, headers } as ProviderRuntimeModel;
  }
  return {
    ...model,
    headers,
    compat: {
      ...model.compat,
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
    },
  } as ProviderRuntimeModel;
}
