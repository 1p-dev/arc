/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { onContactsChanged } from "@/gateway/contactsApi";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { resolveAvatarRef } from "@/lib/agentAvatar";
import { gravatarUrl, isEmailLike } from "@/lib/gravatar";
import { isLocalAvatarRef } from "@/lib/localAvatarRef";

/**
 * WHO THE OPERATOR IS, for every surface in the UI: the one hook.
 *
 * The operator's name, the line under it and their picture live on their
 * contact card (the runtime's `flowdown/runtime/operator-card.ts`), read here
 * through `contacts.operator.get`. The chat's user row, the sidebar's user
 * card and Admin > User all read this, never Branding, which held these fields
 * until 2026-09-23 (operator ruling). Edit them on the card, in Contacts.
 *
 * Read on connect, again whenever `notifyOperatorCardChanged()` is called
 * (the Contacts page calls it after saving the card or its picture), and again
 * when the runtime says the card changed (`contacts.changed` naming it: an
 * agent, another tab or the migration wrote it). A change to any other
 * contact costs nothing here.
 */

/** The runtime's `OperatorIdentity` as it crosses the wire. */
type WireOperatorIdentity = {
  contactId?: string;
  handle?: string;
  displayName?: string;
  name?: string;
  description?: string;
  avatarRef?: string;
};

export type OperatorIdentity = {
  /** The card's id, for the Contacts page link; undefined until read. */
  contactId?: string;
  /** What to show for the operator: the card's name, "You" until it is read. */
  displayName: string;
  /** The line under the name, when the card has one. */
  description?: string;
  /** The card's picture as a URL this browser can load, when it has one. */
  avatarUrl?: string;
  /** A Gravatar for an email-shaped name, the fallback before initials. */
  gravatarUrl?: string;
  /** Up to two initials of the name, the last fallback. */
  initials: string;
  /** Where the card is edited: the Contacts page opened on it. */
  cardPath: string;
  ready: boolean;
};

const FALLBACK_NAME = "You";

/** Contacts, opened on the operator's card (`?list=&contact=`, the page's deep link). */
export function operatorCardPath(contactId: string | undefined): string {
  return contactId
    ? `/manage/contacts?list=list_main&contact=${encodeURIComponent(contactId)}`
    : "/manage/contacts";
}

function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word[0]?.toUpperCase() ?? "")
    .slice(0, 2)
    .join("");
}

const EMPTY: OperatorIdentity = {
  displayName: FALLBACK_NAME,
  initials: initialsOf(FALLBACK_NAME),
  cardPath: operatorCardPath(undefined),
  ready: false,
};

const OperatorIdentityContext = createContext<OperatorIdentity>(EMPTY);

const CHANGED_EVENT = "easy:operator-card-changed";

/** Tell every mounted reader that the operator's card changed, so it reads it again. */
export function notifyOperatorCardChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGED_EVENT));
}

export function OperatorIdentityProvider({ children }: { children: ReactNode }) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [wire, setWire] = useState<WireOperatorIdentity | null>(null);
  const [gravatar, setGravatar] = useState<string | undefined>(undefined);

  const read = useCallback(async () => {
    try {
      const res = await gateway.request("contacts.operator.get", {});
      if (!res.ok) return;
      const identity = (res.payload as { identity?: WireOperatorIdentity } | undefined)?.identity;
      if (identity && typeof identity === "object") setWire(identity);
    } catch (error) {
      console.error("[operator-identity] failed to read the operator's card", error);
    }
  }, [gateway]);

  useEffect(() => {
    if (status !== "connected") return;
    void read();
    const onChanged = () => { void read(); };
    window.addEventListener(CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CHANGED_EVENT, onChanged);
  }, [read, status]);

  // The card's id as last read; before the first read, any change may be it.
  const cardIdRef = useRef<string | undefined>(undefined);
  cardIdRef.current = wire?.contactId;
  useEffect(
    () =>
      onContactsChanged(gateway, (ids) => {
        const cardId = cardIdRef.current;
        if (!cardId || ids.has(cardId)) void read();
      }),
    [gateway, read],
  );

  const displayName = wire?.displayName?.trim() || FALLBACK_NAME;

  useEffect(() => {
    let cancelled = false;
    if (!isEmailLike(displayName)) {
      setGravatar(undefined);
      return;
    }
    gravatarUrl(displayName)
      .then((url) => { if (!cancelled) setGravatar(url); })
      .catch(() => { if (!cancelled) setGravatar(undefined); });
    return () => { cancelled = true; };
  }, [displayName]);

  const avatarRef = isLocalAvatarRef(wire?.avatarRef) ? wire?.avatarRef : undefined;
  const value: OperatorIdentity = {
    ...(wire?.contactId ? { contactId: wire.contactId } : {}),
    displayName,
    ...(wire?.description ? { description: wire.description } : {}),
    ...(avatarRef ? { avatarUrl: resolveAvatarRef(avatarRef) ?? avatarRef } : {}),
    ...(gravatar ? { gravatarUrl: gravatar } : {}),
    initials: initialsOf(displayName),
    cardPath: operatorCardPath(wire?.contactId),
    ready: wire !== null,
  };

  return <OperatorIdentityContext.Provider value={value}>{children}</OperatorIdentityContext.Provider>;
}

/**
 * The operator's identity. Outside the provider (a test rendering one
 * component) it is the unread identity, "You" with no picture, rather than a
 * throw.
 */
export function useOperatorIdentity(): OperatorIdentity {
  return useContext(OperatorIdentityContext);
}
