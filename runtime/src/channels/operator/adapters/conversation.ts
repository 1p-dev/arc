import type { PlayerOneConfig } from "../../../config/types.player-one.js";
import { getPrimaryContact, MAIN_LIST_ID } from "../../../flowdown/runtime/contacts.js";
import { isChannelOperatorIdentity, isGroupOperatorContext } from "../../../infra/exec-approval-chat-approver.js";
import {
  findOperatorRequestForNativeReply,
  findSolePendingForChannelTarget,
  getOperatorChannelConfig,
  isConfiguredOperatorChannelTarget,
  type OperatorRequest,
} from "../registry.js";
import type { AdapterInboundMatch, OperatorChannelInboundEvent, OperatorChannelReturnAdapter } from "./contract.js";

export type ConversationReplyAdapterConfig = {
  channel: string;
  cfg?: PlayerOneConfig;
  enabled?: () => boolean;
  log?: { info: (message: string) => void };
};

/**
 * True when an inbox item is addressed to a non-operator contact (N-13 / N-14).
 * Non-operator contacts are authorized for native replies by the exact
 * `(channel, accountId, conversationId, messageId)` delivery row recorded in
 * `operator_request_deliveries` (plus `inbound_claim`'s `senderUnverified` gate),
 * whereas operator-addressed items additionally require the sender to still be
 * a configured operator target.
 */
function isNonOperatorInboxRequest(request: OperatorRequest): boolean {
  if (request.tags?.includes("recipient:operator")) {
    return false;
  }
  const primaryOperator = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
  if (primaryOperator && request.recipientContactId === primaryOperator.id) {
    return false;
  }
  if (request.tags?.includes("recipient:other")) {
    return true;
  }
  return Boolean(
    request.tags?.some(
      (tag) =>
        tag.startsWith("recipient:contact:") && (!primaryOperator || tag !== `recipient:contact:${primaryOperator.id}`),
    ),
  );
}

/** Correlate a reply while leaving the conversation owned by its channel agent. */
export function createConversationReplyAdapter(cfg: ConversationReplyAdapterConfig): OperatorChannelReturnAdapter {
  const channel = cfg.channel.trim().toLowerCase();
  return {
    id: channel,
    enabled: cfg.enabled ?? (() => true),
    async onInbound(event: OperatorChannelInboundEvent): Promise<AdapterInboundMatch> {
      const conversationId = event.conversationId?.trim();
      const content = event.content ?? "";
      if (!conversationId) {
        return { matched: false };
      }
      const isOperatorTarget = isConfiguredOperatorChannelTarget({
        channel,
        accountId: event.accountId,
        conversationId,
      });
      const isGroupContext = isGroupOperatorContext({
        channel,
        conversationId,
        sessionKey: event.sessionKey,
        isGroup: event.isGroup,
      });
      const isOperatorSender =
        !isGroupContext ||
        isChannelOperatorIdentity({
          channel,
          accountId: event.accountId,
          senderId: event.senderId,
          isGroup: true,
          conversationId,
          cfg: cfg.cfg,
          readConfig: getOperatorChannelConfig,
        });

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
          if (!target) {
            continue;
          }
          const isOtherRecipient = isNonOperatorInboxRequest(target.request);
          if (isOtherRecipient ? !target.answers : !isOperatorTarget || !isOperatorSender) {
            continue;
          }
          if (target.answers || content.trim()) {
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
      if (!isNonOperatorInboxRequest(request) && (!isOperatorTarget || !isOperatorSender)) {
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
