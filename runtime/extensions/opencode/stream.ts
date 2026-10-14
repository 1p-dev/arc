import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createCatalogueReasoningEffortWrapper } from "player-one/plugin-sdk/provider-stream";

/** The header OpenCode reads a conversation's session from (https://opencode.ai/docs/go.md, "Where can I use it?"). */
export const OPENCODE_SESSION_HEADER = "x-opencode-session";

/**
 * OpenCode Zen's wire rules, applied to every request:
 * - the row's own effort level as the model's native value
 *   (createCatalogueReasoningEffortWrapper), because OpenCode's models take
 *   narrow effort sets (one takes only "max");
 * - a stable session id in `x-opencode-session`, which OpenCode asks every
 *   client to send "so we can optimize routing and prompt caching";
 * - `max_tokens` on Chat Completions, the field OpenCode's own clients send
 *   (pi would send `max_completion_tokens` to this host).
 */
export function wrapOpencodeStream(
  streamFn: StreamFn | undefined,
  thinkingLevel: Parameters<typeof createCatalogueReasoningEffortWrapper>[1],
): StreamFn {
  const withEffort = createCatalogueReasoningEffortWrapper(streamFn, thinkingLevel);
  return (model, context, options) => {
    const sessionId = options?.sessionId?.trim();
    const nextModel =
      model.api === "openai-completions"
        ? ({ ...model, compat: { ...model.compat, maxTokensField: "max_tokens" } } as typeof model)
        : model;
    const nextOptions = sessionId
      ? { ...options, headers: { ...options?.headers, [OPENCODE_SESSION_HEADER]: sessionId } }
      : options;
    return withEffort(nextModel, context, nextOptions);
  };
}
