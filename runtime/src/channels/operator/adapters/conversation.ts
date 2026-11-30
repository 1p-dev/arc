import {
  findOperatorRequestForNativeReply,
  findSolePendingForChannelTarget,
  isConfiguredOperatorChannelTarget,
} from "../registry.js";
import type { AdapterInboundMatch, OperatorChannelInboundEvent, OperatorChannelReturnAdapter } from "./contract.js";

export type ConversationReplyAdapterConfig = {
  channel: string;
  enabled?: () => boolean;
  log?: { info: (message: string) => void };
};

/** Correlate a reply while leaving the conversation owned by its channel agent. */
export function createConversationReplyAdapter(cfg: ConversationReplyAdapterConfig): OperatorChannelReturnAdapter {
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

      const replyCandidates: string[] = [];
      const seenReplyIds = new Set<string>();
      const addReplyCandidate = (value: string | undefined) => {
        const trimmed = value?.trim();
        if (trimmed && !seenReplyIds.has(trimmed)) {
          seenReplyIds.add(trimmed);
          replyCandidates.push(trimmed);
        }
      };
      addReplyCandidate(event.replyToMessageId);
      for (const candidate of event.replyToMessageIds ?? []) {
        addReplyCandidate(candidate);
      }

      if (replyCandidates.length > 0) {
        for (const replyToMessageId of replyCandidates) {
          const target = findOperatorRequestForNativeReply({
            channel,
            accountId: event.accountId,
            conversationId,
            replyToMessageId,
          });
          if (target && (target.answers || content.trim())) {
            const kind = target.answers ? "answer" : "reply";
            cfg.log?.info(`native-reply ${kind} request=${target.request.id} conversation=${conversationId}`);
            return {
              matched: true,
              requestId: target.request.id,
              kind,
              answer: content.trim(),
              senderRef: event.senderId,
            };
          }
        }
        // A reply to some other message is about that message, not about
        // whichever question happens to be open: it stays ordinary chat, where
        // the channel's agent sees the open questions and can ask.
        return { matched: false };
      }

      if (event.requireNativeReply) {
        return { matched: false };
      }

      if (!content.trim()) {
        return { matched: false };
      }
      const request = findSolePendingForChannelTarget({
        channel,
        accountId: event.accountId,
        conversationId,
      });
      if (!request) {
        return { matched: false };
      }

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
