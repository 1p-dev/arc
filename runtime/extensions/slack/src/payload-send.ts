import { attachChannelToResult, type ChannelOutboundAdapter } from "player-one/plugin-sdk/channel-send-result";
import { resolveInteractiveTextFallback, type InteractiveReply } from "player-one/plugin-sdk/interactive-runtime";
import {
  resolvePayloadMediaUrls,
  sendPayloadMediaSequence,
  sendPayloadMediaSequenceAndFinalize,
} from "player-one/plugin-sdk/reply-payload";
import { parseSlackBlocksInput } from "./blocks-input.js";
import { buildSlackInteractiveBlocks, type SlackBlock } from "./blocks-render.js";
import { markdownToSlackMrkdwn } from "./format.js";

/**
 * A payload that carries buttons or Slack blocks, as Slack shows it: the one
 * owner of that rendering, shared by the Slack channel plugin's outbound (what
 * the gateway delivers through: operator questions, exec approvals, routed
 * replies) and `slackOutbound`.
 *
 * Before this the plugin's outbound had no payload sender, so the gateway sent
 * every such payload as its text alone: an operator question's choices and an
 * exec approval's Once, Always and No arrived on Slack as plain text with no
 * buttons (#904, mai, 2026-10-02), while `slackOutbound`, which rendered them,
 * was reached only by tests.
 */

const SLACK_MAX_BLOCKS = 50;

/** One message, as the channel's own send takes it. */
export type SlackPayloadMessage = {
  text: string;
  mediaUrl?: string;
  blocks?: SlackBlock[];
};

type SlackPayload = Parameters<NonNullable<ChannelOutboundAdapter["sendPayload"]>>[0]["payload"];

function renderInteractive(interactive?: InteractiveReply): SlackBlock[] | undefined {
  if (!interactive) {
    return undefined;
  }
  const blocks = buildSlackInteractiveBlocks(interactive);
  return blocks.length > 0 ? blocks : undefined;
}

/**
 * Slack shows a message's blocks and not its text once it has any, so text
 * sent with nothing but buttons leads them as a section of its own. Without
 * it an operator question or an exec approval would arrive as bare buttons,
 * the question only in the notification. Interactive content that carries its
 * own text (a reply's Slack directives) already shows it.
 */
function withVisibleText(text: string | undefined, interactive: InteractiveReply): InteractiveReply {
  const visible = text?.trim();
  if (!visible || interactive.blocks.some((block) => block.type === "text")) {
    return interactive;
  }
  return { ...interactive, blocks: [{ type: "text", text: markdownToSlackMrkdwn(visible) }, ...interactive.blocks] };
}

/** The blocks a payload is sent with, or undefined for a payload Slack shows as text. */
export function resolveSlackPayloadBlocks(payload: SlackPayload): SlackBlock[] | undefined {
  const slackData = payload.channelData?.slack;
  const renderedInteractive = renderInteractive(payload.interactive);
  if (!slackData || typeof slackData !== "object" || Array.isArray(slackData)) {
    return renderedInteractive && payload.interactive
      ? renderInteractive(withVisibleText(payload.text, payload.interactive))
      : undefined;
  }
  const existingBlocks = parseSlackBlocksInput((slackData as { blocks?: unknown }).blocks) as SlackBlock[] | undefined;
  const mergedBlocks = [...(existingBlocks ?? []), ...(renderedInteractive ?? [])];
  if (mergedBlocks.length === 0) {
    return undefined;
  }
  if (mergedBlocks.length > SLACK_MAX_BLOCKS) {
    throw new Error(`Slack blocks cannot exceed ${SLACK_MAX_BLOCKS} items after interactive render`);
  }
  return mergedBlocks;
}

/**
 * Sends a payload through the channel's own send: its media first, each as a
 * message of its own, then the text with the blocks. A payload with nothing to
 * render as blocks goes as text and media, as a plain reply does.
 */
export async function sendSlackPayload<TResult extends object>(params: {
  payload: SlackPayload;
  send: (message: SlackPayloadMessage) => Promise<TResult>;
}) {
  const payload = {
    ...params.payload,
    text: resolveInteractiveTextFallback({ text: params.payload.text, interactive: params.payload.interactive }) ?? "",
  };
  const blocks = resolveSlackPayloadBlocks(payload);
  const mediaUrls = resolvePayloadMediaUrls(payload);
  if (!blocks) {
    if (mediaUrls.length > 0) {
      const last = await sendPayloadMediaSequence({
        text: payload.text,
        mediaUrls,
        send: async ({ text, mediaUrl }) => await params.send({ text, mediaUrl }),
      });
      return attachChannelToResult("slack", last ?? { messageId: "" });
    }
    if (!payload.text) {
      return attachChannelToResult("slack", { messageId: "" });
    }
    return attachChannelToResult("slack", await params.send({ text: payload.text }));
  }
  return attachChannelToResult(
    "slack",
    await sendPayloadMediaSequenceAndFinalize({
      text: "",
      mediaUrls,
      send: async ({ text, mediaUrl }) => await params.send({ text, mediaUrl }),
      finalize: async () => await params.send({ text: payload.text, blocks }),
    }),
  );
}
