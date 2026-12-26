/**
 * Channels whose inbound messages can never carry operator authority (D-1211).
 *
 * Email headers can be spoofed and IRC identifies senders only by a claimed
 * nick, so verified rows for these channels on the operator's contact card
 * route outbound alerts only and never authorize inbound operator answers,
 * approvals, card buttons, or choices. Kept in its own leaf module so the
 * channel-agnostic operator setup and registry files stay free of hardcoded
 * messaging channel literals (`notifications/messaging-adapter.test.ts`).
 */
const NON_OPERATOR_INBOUND_CHANNELS: ReadonlySet<string> = new Set(["email", "irc", "internet-relay-chat"]);

/**
 * Whether a message arrived on one of those channels, read from its ingress (`Provider`, `Surface`) and never from where
 * a reply goes, so the operator's own turn that only delivers to one of them stays the operator's.
 */
export function arrivedWithoutOperatorAuthority(ingress: {
  provider?: string | null;
  surface?: string | null;
}): boolean {
  return [ingress.provider, ingress.surface].some((channel) => channel?.trim() && !channelCanAnswerAsOperator(channel));
}

export function channelCanAnswerAsOperator(channel: string | null | undefined): boolean {
  if (typeof channel !== "string") {
    return false;
  }
  const normalized = channel.trim().toLowerCase();
  return normalized.length > 0 && !NON_OPERATOR_INBOUND_CHANNELS.has(normalized);
}
