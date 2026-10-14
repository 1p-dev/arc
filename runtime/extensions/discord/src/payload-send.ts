import { attachChannelToResult, type ChannelOutboundAdapter } from "player-one/plugin-sdk/channel-send-result";
import { resolvePayloadMediaUrls, sendPayloadMediaSequenceOrFallback } from "player-one/plugin-sdk/reply-payload";
import type { DiscordComponentMessageSpec } from "./components.js";
import { buildDiscordInteractiveComponents } from "./shared-interactive.js";

/**
 * A payload that carries buttons or Discord components, as Discord shows it:
 * the one owner of that rendering, shared by the Discord channel plugin's
 * outbound (what the gateway delivers through: operator questions, exec
 * approvals, routed replies) and `discordOutbound`.
 *
 * Before this the plugin's outbound had no payload sender, so the gateway sent
 * every such payload as its text alone: an operator question's choices and an
 * exec approval's Once, Always and No reached Discord as plain text with no
 * buttons, while `discordOutbound`, which rendered them, was reached only by
 * tests. The Slack plugin had the same gap (#904).
 */

type DiscordPayload = Parameters<NonNullable<ChannelOutboundAdapter["sendPayload"]>>[0]["payload"];

/**
 * The components a payload is sent with, or undefined for a payload Discord
 * shows as text and media. Discord draws a message with components as the
 * components alone, so the payload's text leads them as a text display of its
 * own, unless the components bring their own text. Text blocks among the
 * buttons stay where they were written.
 */
export function resolveDiscordPayloadComponents(payload: DiscordPayload): DiscordComponentMessageSpec | undefined {
  const discordData = payload.channelData?.discord as { components?: DiscordComponentMessageSpec } | undefined;
  const spec = discordData?.components ?? buildDiscordInteractiveComponents(payload.interactive);
  if (!spec || spec.text) {
    return spec;
  }
  return { ...spec, text: payload.text?.trim() ? payload.text : undefined };
}

/**
 * Sends a payload with components through the channel's own sends: the
 * components message first, carrying the first media, then each further media
 * as a message of its own. Returns null for a payload with no components,
 * which the caller sends as text and media, as a plain reply.
 */
export async function sendDiscordPayload<TResult extends { messageId: string }>(params: {
  payload: DiscordPayload;
  /** Where the message goes, for the result of a send that had nothing to send. */
  target: string;
  sendComponents: (spec: DiscordComponentMessageSpec, mediaUrl?: string) => Promise<TResult>;
  sendMedia: (text: string, mediaUrl: string) => Promise<TResult>;
}) {
  const spec = resolveDiscordPayloadComponents(params.payload);
  if (!spec) {
    return null;
  }
  const result = await sendPayloadMediaSequenceOrFallback<TResult | { messageId: string; channelId: string }>({
    text: params.payload.text ?? "",
    mediaUrls: resolvePayloadMediaUrls(params.payload),
    fallbackResult: { messageId: "", channelId: params.target },
    sendNoMedia: async () => await params.sendComponents(spec),
    send: async ({ text, mediaUrl, isFirst }) =>
      isFirst ? await params.sendComponents(spec, mediaUrl) : await params.sendMedia(text, mediaUrl),
  });
  return attachChannelToResult("discord", result);
}
