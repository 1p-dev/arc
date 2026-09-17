/**
 * Auto-rename Telegram DM forum topics on first message using LLM.
 *
 * This module provides LLM-based label generation.
 * Config resolution is in auto-topic-label-config.ts (lightweight, testable).
 * The actual topic rename call is channel-specific and handled by the caller.
 *
 * The completion itself lives in `agents/simple-completion.ts`, shared with the
 * gateway's chat auto-titler: both want one answer out of a model with no agent
 * session behind it, and only the prompt and the length cap differ.
 */
import { completeSimpleText } from "../../agents/simple-completion.js";
import type { EasyConfig } from "../../config/config.js";

export { resolveAutoTopicLabelConfig } from "./auto-topic-label-config.js";
export type { AutoTopicLabelConfig } from "../../config/types.telegram.js";

const MAX_LABEL_LENGTH = 128;
const TIMEOUT_MS = 15_000;

export type AutoTopicLabelParams = {
  /** The user's first message text. */
  userMessage: string;
  /** System prompt for the LLM. */
  prompt: string;
  /** The full config object. */
  cfg: EasyConfig;
  /** Agent ID for model resolution. */
  agentId?: string;
  /** Routed agent directory for model/auth resolution. */
  agentDir?: string;
};

/**
 * Generate a topic label using LLM.
 * Returns the generated label or null on failure.
 */
export async function generateTopicLabel(params: {
  userMessage: string;
  prompt: string;
  cfg: EasyConfig;
  agentId?: string;
  agentDir?: string;
}): Promise<string | null> {
  const { userMessage, prompt, cfg, agentId, agentDir } = params;
  const text = await completeSimpleText({
    message: `${prompt}\n\n${userMessage}`,
    cfg,
    agentId,
    agentDir,
    maxTokens: 100,
    temperature: 0.3,
    timeoutMs: TIMEOUT_MS,
    logLabel: "auto-topic-label",
  });
  if (!text) {
    return null;
  }
  // Enforce max length for Telegram topic names.
  return text.slice(0, MAX_LABEL_LENGTH);
}
