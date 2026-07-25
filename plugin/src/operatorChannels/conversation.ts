import {
  extractTokenFromText,
  findPendingOperatorRequestForReply,
  findSolePendingForChannelTarget,
  getOperatorRequestByToken,
  isConfiguredOperatorChannelTarget,
  stripToken,
} from "../operatorChannel.js";
import type {
  AdapterInboundMatch,
  OperatorChannelInboundEvent,
  OperatorChannelReturnAdapter,
} from "./contract.js";

export type ConversationReplyAdapterConfig = {
  channel: string;
  enabled?: () => boolean;
  log?: { info: (message: string) => void };
};

/** Correlate a reply while leaving the conversation owned by its channel agent. */
export function createConversationReplyAdapter(
  cfg: ConversationReplyAdapterConfig,
): OperatorChannelReturnAdapter {
  const channel = cfg.channel.trim().toLowerCase();
  return {
    id: channel,
    enabled: cfg.enabled ?? (() => true),
    async onInbound(event: OperatorChannelInboundEvent): Promise<AdapterInboundMatch> {
      const conversationId = event.conversationId?.trim();
      const content = event.content ?? "";
      if (
        !conversationId ||
        !isConfiguredOperatorChannelTarget({
          channel,
          accountId: event.accountId,
          conversationId,
        })
      ) {
        return { matched: false };
      }

      if (event.replyToMessageId) {
        const request = findPendingOperatorRequestForReply({
          channel,
          accountId: event.accountId,
          conversationId,
          replyToMessageId: event.replyToMessageId,
        });
        if (request) {
          cfg.log?.info(
            `native-reply match request=${request.id} conversation=${conversationId}`,
          );
          return {
            matched: true,
            requestId: request.id,
            answer: content.trim(),
            senderRef: event.senderId,
          };
        }
      }

      const token = extractTokenFromText(content); // secret-scan-ok: operator reply token parser
      if (token) {
        const request = getOperatorRequestByToken(token);
        if (request?.status === "pending" && request.channels.includes(channel)) {
          cfg.log?.info(`token match request=${request.id}`);
          return {
            matched: true,
            requestId: request.id,
            answer: stripToken(content),
            senderRef: event.senderId,
          };
        }
      }

      if (!content.trim()) return { matched: false };
      const request = findSolePendingForChannelTarget({
        channel,
        accountId: event.accountId,
        conversationId,
      });
      if (!request) return { matched: false };

      cfg.log?.info(`sole-pending match request=${request.id} conversation=${conversationId}`);
      return {
        matched: true,
        requestId: request.id,
        answer: content.trim(),
        senderRef: event.senderId,
      };
    },
  };
}
