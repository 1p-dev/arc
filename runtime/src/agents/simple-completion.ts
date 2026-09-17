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
 * Resolution follows the agent's own default model
 * (`resolveDefaultModelForAgent`), so the completion runs on whatever the agent
 * is configured with and needs nothing else set up. The Model Router is NOT
 * consulted: a routing scope belongs to a run, and this is not one.
 */
import type { TextContent } from "@earendil-works/pi-ai";
import type { EasyConfig } from "../config/config.js";
import { logVerbose } from "../globals.js";
import { getApiKeyForModel, requireApiKey } from "./model-auth.js";
import { resolveDefaultModelForAgent } from "./model-selection.js";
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
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  /** Prefix for the verbose log line, so a silent failure names its caller. */
  logLabel: string;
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
  const modelRef = resolveDefaultModelForAgent({ cfg, agentId });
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
        temperature,
        signal: controller.signal,
      },
    );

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
