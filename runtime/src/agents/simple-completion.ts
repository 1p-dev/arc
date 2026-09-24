/**
 * One direct model completion, with no agent session behind it.
 *
 * Some work needs a sentence out of a model and nothing else a turn provides:
 * no tools, no skills, no transcript row, no websocket frame, no session to
 * reap afterwards. Telegram's topic labeller was the first
 * (`auto-reply/reply/auto-topic-label.ts`), the gateway's chat auto-titler is
 * the second, and they were about to be the same forty lines twice, which is
 * how the model resolution, the transport preparation and the key lookup drift
 * apart.
 *
 * Which model: the caller's `modelRef` when it gives one, else the agent's own
 * default (`resolveDefaultModelForAgent`), so a caller with nothing to say
 * needs nothing set up. This helper does not consult the Model Router itself,
 * because only the caller knows whether the operator has a rule for the work
 * (the chat titler does: the "Chat titles" rule; the topic labeller does not).
 */
import type { TextContent } from "@earendil-works/pi-ai";
import type { EasyConfig } from "../config/config.js";
import { logVerbose } from "../globals.js";
import { getApiKeyForModel, requireApiKey } from "./model-auth.js";
import { type ModelRef, resolveDefaultModelForAgent } from "./model-selection.js";
import { completeSimple } from "./pi-api-registry.js";
import { resolveModelAsync } from "./pi-embedded-runner/model.js";
import { prepareModelForSimpleCompletion } from "./simple-completion-transport.js";

export type SimpleCompletionParams = {
  /** The whole user message, prompt and content already joined by the caller. */
  message: string;
  cfg: EasyConfig;
  /** Agent ID for model resolution. */
  agentId?: string;
  /** Routed agent directory for model/auth resolution. */
  agentDir?: string;
  /** The model to use. Absent, the agent's default model is used. */
  modelRef?: ModelRef;
  maxTokens: number;
  /** Left out, none is sent: some models refuse the whole request over it. */
  temperature?: number;
  timeoutMs: number;
  /**
   * Throw when the provider answers with an error instead of text. Some
   * providers resolve with `stopReason: "error"` and an empty body, which
   * otherwise reads as "the model said nothing" and hides the reason.
   */
  throwOnProviderError?: boolean;
  /** Prefix for the verbose log line, so a silent failure names its caller. */
  logLabel: string;
  /** Called with the provider's token counts, when the answer carries them. */
  onUsage?: (usage: { input: number; output: number }) => void;
};

function isTextContentBlock(block: { type: string }): block is TextContent {
  return block.type === "text";
}

/**
 * Run the completion and return its text, or null when the model resolved to
 * nothing or answered with nothing. Auth and transport failures THROW: a caller
 * that must stay silent decides that for itself, and swallowing them here would
 * hide a misconfigured provider from every caller at once.
 */
export async function completeSimpleText(params: SimpleCompletionParams): Promise<string | null> {
  const { message, cfg, agentId, agentDir, maxTokens, temperature, timeoutMs, logLabel } = params;
  const modelRef = params.modelRef ?? resolveDefaultModelForAgent({ cfg, agentId });
  if (!modelRef) {
    // No model to complete with: nothing routed, no provider connected.
    logVerbose(`${logLabel}: no model to complete with (no provider connected)`);
    return null;
  }
  const resolved = await resolveModelAsync(modelRef.provider, modelRef.model, agentDir, cfg);
  if (!resolved.model) {
    logVerbose(`${logLabel}: failed to resolve model ${modelRef.provider}/${modelRef.model}`);
    return null;
  }
  const completionModel = prepareModelForSimpleCompletion({ model: resolved.model, cfg });

  const apiKey = requireApiKey(await getApiKeyForModel({ model: completionModel, cfg, agentDir }), modelRef.provider);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const result = await completeSimple(
      completionModel,
      {
        messages: [
          {
            role: "user",
            content: message,
            timestamp: Date.now(),
          },
        ],
      },
      {
        apiKey,
        maxTokens,
        ...(temperature !== undefined ? { temperature } : {}),
        signal: controller.signal,
      },
    );

    if (params.onUsage && result.usage) {
      params.onUsage({ input: result.usage.input, output: result.usage.output });
    }

    if (params.throwOnProviderError && (result.stopReason === "error" || result.stopReason === "aborted")) {
      throw new Error(result.errorMessage || `the provider answered with ${result.stopReason} and no text`);
    }

    const text = result.content
      .filter(isTextContentBlock)
      .map((b) => b.text)
      .join("")
      .trim();

    return text || null;
  } finally {
    clearTimeout(timeout);
  }
}
