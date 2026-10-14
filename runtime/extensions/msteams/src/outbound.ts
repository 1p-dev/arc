import { attachChannelToResult, createAttachedChannelResultAdapter } from "player-one/plugin-sdk/channel-send-result";
import { resolveInteractiveTextFallback } from "player-one/plugin-sdk/interactive-runtime";
import { resolveOutboundSendDep } from "player-one/plugin-sdk/outbound-runtime";
import { resolvePayloadMediaUrls, sendTextMediaPayload } from "player-one/plugin-sdk/reply-payload";
import type { ChannelOutboundAdapter } from "../runtime-api.js";
import { buildMSTeamsButtonsCard } from "./buttons.js";
import { createMSTeamsPollStoreFs } from "./polls.js";
import { getMSTeamsRuntime } from "./runtime.js";
import { sendAdaptiveCardMSTeams, sendMessageMSTeams, sendPollMSTeams } from "./send.js";

export const msteamsOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  chunker: (text, limit) => getMSTeamsRuntime().channel.text.chunkMarkdownText(text, limit),
  chunkerMode: "markdown",
  textChunkLimit: 4000,
  pollMaxOptions: 12,
  // A payload with buttons goes out as an Adaptive Card whose buttons hand
  // their value back when pressed; its files, if any, go first, as messages
  // of their own. Anything else is sent as text and files.
  sendPayload: async (ctx) => {
    const text = resolveInteractiveTextFallback({ text: ctx.payload.text, interactive: ctx.payload.interactive });
    const card = buildMSTeamsButtonsCard({ text, interactive: ctx.payload.interactive });
    if (!card) {
      return await sendTextMediaPayload({ channel: "msteams", ctx, adapter: msteamsOutbound });
    }
    const threadId = ctx.threadId != null ? String(ctx.threadId) : undefined;
    for (const mediaUrl of resolvePayloadMediaUrls(ctx.payload)) {
      await sendMessageMSTeams({
        cfg: ctx.cfg,
        to: ctx.to,
        text: "",
        mediaUrl,
        mediaLocalRoots: ctx.mediaLocalRoots,
        threadId,
      });
    }
    return attachChannelToResult(
      "msteams",
      await sendAdaptiveCardMSTeams({ cfg: ctx.cfg, to: ctx.to, card, threadId }),
    );
  },
  ...createAttachedChannelResultAdapter({
    channel: "msteams",
    sendText: async ({ cfg, to, text, threadId, deps }) => {
      type SendFn = (
        to: string,
        text: string,
        opts?: { threadId?: string },
      ) => Promise<{ messageId: string; conversationId: string }>;
      const send =
        resolveOutboundSendDep<SendFn>(deps, "msteams") ??
        ((to, text, opts) => sendMessageMSTeams({ cfg, to, text, threadId: opts?.threadId }));
      return await send(to, text, { threadId: threadId != null ? String(threadId) : undefined });
    },
    sendMedia: async ({ cfg, to, text, mediaUrl, mediaLocalRoots, threadId, deps }) => {
      type SendFn = (
        to: string,
        text: string,
        opts?: { mediaUrl?: string; mediaLocalRoots?: readonly string[]; threadId?: string },
      ) => Promise<{ messageId: string; conversationId: string }>;
      const send =
        resolveOutboundSendDep<SendFn>(deps, "msteams") ??
        ((to, text, opts) =>
          sendMessageMSTeams({
            cfg,
            to,
            text,
            mediaUrl: opts?.mediaUrl,
            mediaLocalRoots: opts?.mediaLocalRoots,
            threadId: opts?.threadId,
          }));
      return await send(to, text, {
        mediaUrl,
        mediaLocalRoots,
        threadId: threadId != null ? String(threadId) : undefined,
      });
    },
    sendPoll: async ({ cfg, to, poll }) => {
      const maxSelections = poll.maxSelections ?? 1;
      const result = await sendPollMSTeams({
        cfg,
        to,
        question: poll.question,
        options: poll.options,
        maxSelections,
      });
      const pollStore = createMSTeamsPollStoreFs();
      await pollStore.createPoll({
        id: result.pollId,
        question: poll.question,
        options: poll.options,
        maxSelections,
        createdAt: new Date().toISOString(),
        conversationId: result.conversationId,
        messageId: result.messageId,
        votes: {},
      });
      return result;
    },
  }),
};
