import { createAttachedChannelResultAdapter } from "easy/plugin-sdk/channel-send-result";
import { resolveOutboundSendDep } from "easy/plugin-sdk/outbound-runtime";
import type { ChannelOutboundAdapter } from "../runtime-api.js";
import { createMSTeamsPollStoreFs } from "./polls.js";
import { getMSTeamsRuntime } from "./runtime.js";
import { sendMessageMSTeams, sendPollMSTeams } from "./send.js";

export const msteamsOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  chunker: (text, limit) => getMSTeamsRuntime().channel.text.chunkMarkdownText(text, limit),
  chunkerMode: "markdown",
  textChunkLimit: 4000,
  pollMaxOptions: 12,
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
