import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createCatalogueReasoningEffortWrapper } from "player-one/plugin-sdk/provider-stream";

/**
 * Hugging Face's wire rules, applied to every request:
 * - the row's own effort level (createCatalogueReasoningEffortWrapper). The
 *   rows' fixed "adaptive" level sends no effort, where pi would send
 *   "medium";
 * - no `developer` role: the router's providers take the system prompt as
 *   `system`, as pi's own Hugging Face models declare (supportsDeveloperRole
 *   false on every one).
 */
export function wrapHuggingfaceStream(
  streamFn: StreamFn | undefined,
  thinkingLevel: Parameters<typeof createCatalogueReasoningEffortWrapper>[1],
): StreamFn {
  const withEffort = createCatalogueReasoningEffortWrapper(streamFn, thinkingLevel);
  return (model, context, options) =>
    withEffort(
      model.api === "openai-completions"
        ? ({ ...model, compat: { ...model.compat, supportsDeveloperRole: false } } as typeof model)
        : model,
      context,
      options,
    );
}
