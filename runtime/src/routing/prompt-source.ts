/**
 * Centralised prompt-source detection.
 *
 * Returns a coarse bucket describing where a session originated, based purely
 * on the sessionKey shape. Channel-specific guidance (formatting rules, length
 * limits, etc.) is delivered to the agent via auto-force-loaded `channel-<name>`
 * skills wired up in plugin/index.ts -- this module just classifies.
 *
 * Session key patterns:
 *   webchat   → agent:{id}:aa:{uuid}         (UI-generated, `:aa:` marker)
 *   voice     → agent:{id}:voice:{uuid}      (live voice call sessions)
 *   subagent  → agent:{id}:subagent:job-...  (job orchestration sessions)
 *   channel   → anything else with content   (Telegram, Discord, email, ...)
 *   unknown   → empty / missing key
 *
 * For the specific channel name within the `channel` bucket, use
 * extractGatewayChannelFromSessionKey from ./session-key-channel.
 */

export type PromptSource = "webchat" | "voice" | "subagent" | "channel" | "unknown";

/** Detect prompt source from session key pattern. */
export function detectPromptSource(sessionKey: string): PromptSource {
  if (!sessionKey) {
    return "unknown";
  }
  if (sessionKey.includes(":aa:")) {
    return "webchat";
  }
  if (sessionKey.includes(":voice:")) {
    return "voice";
  }
  if (sessionKey.includes(":subagent:")) {
    return "subagent";
  }
  return "channel";
}
