import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createCatalogueReasoningEffortWrapper } from "player-one/plugin-sdk/provider-stream";

/**
 * Synthetic's wire rules, applied to every Chat Completions request
 * (https://dev.synthetic.new/docs/openai/chat-completions, read 2026-09-24):
 * - the row's own effort level as reasoning_effort
 *   (createCatalogueReasoningEffortWrapper), because Synthetic's models take
 *   different sets: Kimi K3 takes low, high and max, Qwen 3.8 27B low, medium
 *   and xhigh;
 * - no `developer` role and no `store` field. pi sends both to a host it takes
 *   for OpenAI's own, and Synthetic's reference lists neither: its roles are
 *   system, user, assistant and tool, and it names no `store` parameter.
 */
export function wrapSyntheticStream(
  streamFn: StreamFn | undefined,
  thinkingLevel: Parameters<typeof createCatalogueReasoningEffortWrapper>[1],
): StreamFn {
  const withEffort = createCatalogueReasoningEffortWrapper(streamFn, thinkingLevel);
  return (model, context, options) =>
    withEffort(
      model.api === "openai-completions"
        ? ({
            ...model,
            compat: { ...model.compat, supportsDeveloperRole: false, supportsStore: false },
          } as typeof model)
        : model,
      context,
      options,
    );
}
