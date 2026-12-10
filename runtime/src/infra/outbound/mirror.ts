export type OutboundMirror = {
  sessionKey: string;
  agentId?: string;
  text?: string;
  mediaUrls?: string[];
  idempotencyKey?: string;
  /**
   * Optional post-delivery route refinement (e.g. re-keying a Telegram
   * `@username` send to the numeric `chatId` returned by the Telegram API so
   * the mirrored line lands in the same session as inbound messages).
   */
  resolveAfterDelivery?: (
    delivered: { chatId?: unknown } | undefined,
  ) => Promise<{ sessionKey: string; agentId?: string } | null>;
};

export type DeliveryMirror = OutboundMirror & {
  /** Whether this message is being sent in a group/channel context */
  isGroup?: boolean;
  /** Group or channel identifier for correlation with received events */
  groupId?: string;
};
