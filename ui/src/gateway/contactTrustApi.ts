/**
 * The Trusted switch of a contact card (`contacts.trust.get` and `.set`, `runtime/src/gateway/player-one-registrations/
 * runtime/contactsTrustGateway.ts`). A refusal comes back as an Error carrying the runtime's own sentence.
 */

import type { GatewayClient } from "@/gateway/client";

/** One of the operator's own chats, which a trusted person's messages may reach. */
export type TrustChat = { sessionKey: string; agentId: string; title: string | null };

export type ContactTrustState = {
  contactId: string;
  trusted: boolean;
  /** The card has a verified direct chat to know the person by. */
  available: boolean;
  /** The chat their messages reach, while trusted. */
  messageSessionKey?: string;
  /** The chat chosen beforehand: the operator's own with their main agent, when there is only one. */
  suggestedSessionKey?: string;
  chats: TrustChat[];
};

type Gateway = Pick<GatewayClient, "request">;

async function call(gateway: Gateway, method: string, params: Record<string, unknown>): Promise<ContactTrustState> {
  const res = await gateway.request(method, params);
  const payload = (res.payload ?? {}) as Partial<ContactTrustState> & { error?: string; message?: string };
  if (!res.ok) throw new Error(payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`);
  return {
    contactId: payload.contactId ?? "",
    trusted: payload.trusted === true,
    available: payload.available === true,
    ...(payload.messageSessionKey ? { messageSessionKey: payload.messageSessionKey } : {}),
    ...(payload.suggestedSessionKey ? { suggestedSessionKey: payload.suggestedSessionKey } : {}),
    chats: Array.isArray(payload.chats) ? payload.chats : [],
  };
}

export function contactTrustGet(gateway: Gateway, contactId: string): Promise<ContactTrustState> {
  return call(gateway, "contacts.trust.get", { contactId });
}

export function contactTrustSet(
  gateway: Gateway,
  contactId: string,
  trust: { trusted: false } | { trusted: true; messageSessionKey: string },
): Promise<ContactTrustState> {
  return call(gateway, "contacts.trust.set", { contactId, ...trust });
}
