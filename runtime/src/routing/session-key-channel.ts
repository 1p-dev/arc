/**
 * Extract a real runtime channel name from a sessionKey.
 *
 * sessionKey shapes we see in production:
 *   - `agent:<id>:<channel>:<rest>` -- 4-part real-channel sessions
 *     (telegram, email, slack, ...) where parts[2] is a runtime channel.
 *   - `agent:<id>:aa:<uuid>` -- assistant-ui webchat. `aa` is a URL route
 *     prefix, NOT a runtime channel name.
 *   - `agent:<id>:cron:<jobid>` -- cron-triggered sessions. `cron` is a
 *     session prefix, NOT a channel.
 *   - `agent:<id>:fresh:<corr>` -- runtime-internal "fresh" mediator.
 *   - `agent:<id>:<custom-3-part>` -- script-created sessions.
 *   - `flow-healing:<runId>` etc. -- synthetic, no agent prefix at all.
 *
 * For real channels we want `deliver:true` + `channel:<name>` so Player One
 * routes the response to the operator's surface. For everything else
 * (webchat WS, runtime-internal, scripts, synthetic) there is no channel
 * destination -- callers use `deliver:false`.
 *
 * We allowlist real channel names rather than blacklisting known
 * non-channels because non-channels are open-ended (any new session
 * prefix would break) while runtime channels are a closed set defined by
 * Player One's plugin registry. If Player One adds a new channel, add it
 * here -- the failure mode is loud ("Channel is required when multiple
 * channels are configured" / "unknown channel: X") so drift is caught
 * fast in any multi-channel install.
 *
 * Source of truth in Player One: `listGatewayMessageChannels()` in
 * `player-one/src/utils/message-channel.ts`. Keep this set aligned with
 * the built-in channels + commonly-installed plugin channels.
 */

const KNOWN_GATEWAY_CHANNELS = new Set<string>([
  "webchat",
  "telegram",
  "email",
  "slack",
  "signal",
  "imessage",
  "discord",
  "whatsapp",
  "matrix",
  "googlechat",
  "msteams",
  "voice-call",
  "zalo",
  "zalouser",
]);

export function extractGatewayChannelFromSessionKey(sessionKey: string): string | undefined {
  const parts = sessionKey.split(":");
  if (parts.length < 4 || parts[0] !== "agent") {
    return undefined;
  }
  const raw = parts[2]?.trim().toLowerCase();
  if (!raw) {
    return undefined;
  }
  return KNOWN_GATEWAY_CHANNELS.has(raw) ? raw : undefined;
}

/**
 * Resolve the transport for the current prompt build.
 *
 * Shared sessions such as `agent:main:main` do not encode a transport in
 * their key. The prompt hook does receive the live delivery context, though,
 * so prefer it and retain session-key inference as the legacy fallback.
 */
export function resolveGatewayChannelForPrompt(params: {
  sessionKey: string;
  channelId?: unknown;
  messageProvider?: unknown;
}): string | undefined {
  for (const candidate of [params.channelId, params.messageProvider]) {
    if (typeof candidate !== "string") {
      continue;
    }
    const channel = candidate.trim().toLowerCase();
    if (KNOWN_GATEWAY_CHANNELS.has(channel)) {
      return channel;
    }
  }
  return extractGatewayChannelFromSessionKey(params.sessionKey);
}

export function isKnownGatewayChannel(value: string): boolean {
  return KNOWN_GATEWAY_CHANNELS.has(value.trim().toLowerCase());
}
