/**
 * The Trusted switch at the top of a person's contact card: whether they may write to one of the operator's own chats,
 * and which chat their messages reach. A draft like the rest of the card, applied on Save
 * (`contacts.trust.set`, `gateway/contactTrustApi.ts`).
 */

import { useEffect, useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { type ContactTrustState, contactTrustGet, type TrustChat } from "@/gateway/contactTrustApi";
import type { GatewayClient } from "@/gateway/client";
import { useAgentList } from "@/monitors/hooks";

export type ContactTrustDraft = {
  /** What the runtime last answered; undefined until it has, and for a card with no switch. */
  state: ContactTrustState | undefined;
  trusted: boolean;
  chat: string;
  dirty: boolean;
  setTrusted: (trusted: boolean) => void;
  setChat: (sessionKey: string) => void;
};

/**
 * The switch as the operator is editing it. `contactId` is undefined for a card that has none (an agent's, the
 * operator's own). `readKey` changes when the card's channels do, which is when the switch may open or close.
 */
export function useContactTrustDraft(
  gateway: Pick<GatewayClient, "request">,
  contactId: string | undefined,
  readKey: string,
): ContactTrustDraft {
  const [state, setState] = useState<ContactTrustState>();
  const [edited, setEdited] = useState<{ trusted?: boolean; chat?: string }>({});
  useEffect(() => {
    if (!contactId) return;
    let current = true;
    contactTrustGet(gateway, contactId)
      .then((next) => {
        if (current) setState(next);
      })
      // A connection that may not read the switch shows the card without it.
      .catch(() => {
        if (current) setState(undefined);
      });
    return () => {
      current = false;
    };
  }, [gateway, contactId, readKey]);

  const savedChat = state?.messageSessionKey ?? "";
  const trusted = edited.trusted ?? state?.trusted ?? false;
  const chat = edited.chat ?? (savedChat || state?.suggestedSessionKey || "");
  return {
    state,
    trusted,
    chat,
    dirty: state !== undefined && (trusted !== state.trusted || (trusted && chat !== savedChat)),
    setTrusted: (next) => setEdited((draft) => ({ ...draft, trusted: next })),
    setChat: (next) => setEdited((draft) => ({ ...draft, chat: next })),
  };
}

/** A chat by its own title and its agent, so that two with one agent can be told apart. */
function useChatLabel(): (chat: TrustChat) => string {
  const agents = useAgentList();
  return (chat) => {
    const agent = agents.find((entry) => entry.id === chat.agentId)?.name ?? chat.agentId;
    return `${chat.title?.trim() || "Untitled chat"} (${agent})`;
  };
}

export function ContactTrustSection({ name, draft }: { name: string; draft: ContactTrustDraft }) {
  const { state, trusted, chat } = draft;
  const chatLabel = useChatLabel();
  if (!state) return null;
  // On, and left on, stays switchable however the card's channels changed since.
  const locked = !state.available && !trusted;
  return (
    <section className="space-y-3" data-contact-trust={trusted ? "on" : "off"}>
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="contact-trusted" className="text-sm font-semibold text-foreground">
          Trusted
        </Label>
        <Switch
          id="contact-trusted"
          checked={trusted}
          disabled={locked}
          onCheckedChange={draft.setTrusted}
          aria-describedby="contact-trusted-note"
        />
      </div>
      <p id="contact-trusted-note" className="text-sm text-muted-foreground">
        {locked
          ? `To trust ${name}, add their Telegram number below, verify it and save.`
          : trusted
            ? `${name} can send you messages, and answer when one of your chats asks them something. They can’t touch your settings, money, secrets or computers.`
            : `${name} is treated like anyone outside.`}
      </p>
      {trusted ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-2.5">
          <Label htmlFor="contact-trust-chat" className="text-sm font-medium">
            Messages reach
          </Label>
          <Select value={chat} onValueChange={draft.setChat}>
            <SelectTrigger id="contact-trust-chat" className="w-full sm:w-72">
              <SelectValue placeholder="Choose one of your chats" />
            </SelectTrigger>
            <SelectContent>
              {state.chats.map((option) => (
                <SelectItem key={option.sessionKey} value={option.sessionKey}>
                  {chatLabel(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
    </section>
  );
}
