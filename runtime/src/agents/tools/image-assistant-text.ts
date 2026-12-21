import type { AssistantMessage } from "@earendil-works/pi-ai";
import { extractAssistantText } from "../pi-embedded-utils.js";

/**
 * Extract plain description text from an image-model assistant response, or
 * throw a provider-scoped error when the call failed or returned empty text.
 *
 * Kept in its own leaf module rather than `image-tool.helpers.ts` so
 * `media-understanding/image.ts` (and every provider plugin that reaches it)
 * does not pull in `agents/tools/common.ts`, `media/local-roots.ts`,
 * `media-understanding/media-kind.ts`, `chat-catalog`, `jobs`, or `turn-origin`.
 */
export function coerceImageAssistantText(params: {
  message: AssistantMessage;
  provider: string;
  model: string;
}): string {
  const stop = params.message.stopReason;
  const errorMessage = params.message.errorMessage?.trim();
  if (stop === "error" || stop === "aborted") {
    throw new Error(
      errorMessage
        ? `Image model failed (${params.provider}/${params.model}): ${errorMessage}`
        : `Image model failed (${params.provider}/${params.model})`,
    );
  }
  if (errorMessage) {
    throw new Error(`Image model failed (${params.provider}/${params.model}): ${errorMessage}`);
  }
  const text = extractAssistantText(params.message);
  if (text.trim()) {
    return text.trim();
  }
  throw new Error(`Image model returned no text (${params.provider}/${params.model}).`);
}
