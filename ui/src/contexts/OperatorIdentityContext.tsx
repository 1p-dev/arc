/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { onContactsChanged } from "@/gateway/contactsApi";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { resolveAvatarRef } from "@/lib/agentAvatar";
import { gravatarUrl, isEmailLike } from "@/lib/gravatar";
import { isLocalAvatarRef } from "@/lib/localAvatarRef";
import {
  DEFAULT_TEAM_CHAT_DISPLAY,
  readTeamChatDisplayMode,
  type TeamChatDisplayMode,
} from "@/lib/team-chat-display";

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
 *
 * The same read carries how the operator's chats draw messages between agents
 * (`teamChatDisplay`, `lib/team-chat-display.ts`), a preference on the same
 * card: kept beside the identity rather than in it, and read by
 * `useOperatorTeamChatDisplay`. An agent that changes it writes the card, so
 * the `contacts.changed` read above is what redraws an open chat.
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
  /** What to show for the operator: the card's name, "Player One" until it is read. */
  displayName: string;
  /** The line under the name, when the card has one. */
  description?: string;
  /** The card's picture as a URL this browser can load, when it has one. */
  avatarUrl?: string;
  /**
   * A Gravatar for an email-shaped name, the fallback before initials. Only
   * when the operator turned Gravatar on (their card's switch, off by default,
   * A-1125-41): off, nothing is sent to gravatar.com, not even the hash.
   */
  gravatarUrl?: string;
  /** Up to two initials of the name, the last fallback. */
  initials: string;
  /** Where the card is edited: the Contacts page opened on it. */
  cardPath: string;
  ready: boolean;
};

/** The operator's default name (runtime `canon/default-names.ts`), shown while the card loads. */
const FALLBACK_NAME = "Player One";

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

export type OperatorTeamChatDisplay = {
  /** The mode in force: the card's, `compact` until it is read. */
  mode: TeamChatDisplayMode;
  /** Write a mode to the card. Answers false when the write was refused or failed. */
  setMode: (mode: TeamChatDisplayMode) => Promise<boolean>;
};

const OperatorTeamChatDisplayContext = createContext<OperatorTeamChatDisplay>({
  mode: DEFAULT_TEAM_CHAT_DISPLAY,
  setMode: async () => false,
});

export type OperatorGravatar = {
  /** The card's switch: false until read, and false unless the operator turned it on. */
  on: boolean;
  /** Write the switch to the card. Answers false when the write was refused or failed. */
  setOn: (on: boolean) => Promise<boolean>;
};

const OperatorGravatarContext = createContext<OperatorGravatar>({ on: false, setOn: async () => false });

const CHANGED_EVENT = "player-one:operator-card-changed";

/** Tell every mounted reader that the operator's card changed, so it reads it again. */
export function notifyOperatorCardChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGED_EVENT));
}

export function OperatorIdentityProvider({ children }: { children: ReactNode }) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [wire, setWire] = useState<WireOperatorIdentity | null>(null);
  const [gravatar, setGravatar] = useState<string | undefined>(undefined);
  const [teamChatDisplay, setTeamChatDisplay] = useState<TeamChatDisplayMode>(DEFAULT_TEAM_CHAT_DISPLAY);
  const [gravatarOn, setGravatarOn] = useState(false);

  const read = useCallback(async () => {
    try {
      const res = await gateway.request("contacts.operator.get", {});
      if (!res.ok) return;
      const payload = res.payload as
        | { identity?: WireOperatorIdentity; teamChatDisplay?: unknown; gravatar?: unknown }
        | undefined;
      const identity = payload?.identity;
      if (identity && typeof identity === "object") setWire(identity);
      setTeamChatDisplay(readTeamChatDisplayMode(payload?.teamChatDisplay));
      setGravatarOn(payload?.gravatar === true);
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
    if (!gravatarOn || !isEmailLike(displayName)) {
      setGravatar(undefined);
      return;
    }
    gravatarUrl(displayName)
      .then((url) => { if (!cancelled) setGravatar(url); })
      .catch(() => { if (!cancelled) setGravatar(undefined); });
    return () => { cancelled = true; };
  }, [displayName, gravatarOn]);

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

  // Shown at once and written to the card; the card's own answer (the write's
  // `contacts.changed`, then the read) settles it, and a refused write puts
  // the last known mode back.
  const contactId = wire?.contactId;
  const displayRef = useRef(teamChatDisplay);
  displayRef.current = teamChatDisplay;
  const setMode = useCallback(
    async (mode: TeamChatDisplayMode) => {
      if (!contactId) return false;
      const before = displayRef.current;
      setTeamChatDisplay(mode);
      try {
        const res = await gateway.request("contacts.update", { id: contactId, teamChatDisplay: mode });
        if (res.ok) return true;
      } catch (error) {
        console.error("[operator-identity] failed to set the team message display", error);
      }
      setTeamChatDisplay(before);
      return false;
    },
    [contactId, gateway],
  );
  const display = useMemo<OperatorTeamChatDisplay>(() => ({ mode: teamChatDisplay, setMode }), [teamChatDisplay, setMode]);

  // As the display mode: shown at once, written to the card, put back if refused.
  const gravatarRef = useRef(gravatarOn);
  gravatarRef.current = gravatarOn;
  const setGravatarSwitch = useCallback(
    async (on: boolean) => {
      if (!contactId) return false;
      const before = gravatarRef.current;
      setGravatarOn(on);
      try {
        const res = await gateway.request("contacts.update", { id: contactId, gravatar: on });
        if (res.ok) return true;
      } catch (error) {
        console.error("[operator-identity] failed to set the Gravatar switch", error);
      }
      setGravatarOn(before);
      return false;
    },
    [contactId, gateway],
  );
  const gravatarSwitch = useMemo<OperatorGravatar>(
    () => ({ on: gravatarOn, setOn: setGravatarSwitch }),
    [gravatarOn, setGravatarSwitch],
  );

  return (
    <OperatorIdentityContext.Provider value={value}>
      <OperatorTeamChatDisplayContext.Provider value={display}>
        <OperatorGravatarContext.Provider value={gravatarSwitch}>{children}</OperatorGravatarContext.Provider>
      </OperatorTeamChatDisplayContext.Provider>
    </OperatorIdentityContext.Provider>
  );
}

/**
 * The operator's identity. Outside the provider (a test rendering one
 * component) it is the unread identity, "Player One" with no picture, rather than a
 * throw.
 */
export function useOperatorIdentity(): OperatorIdentity {
  return useContext(OperatorIdentityContext);
}

/**
 * How the operator's chats draw messages between agents, and the way to change
 * it. Outside the provider it is `compact` and a setter that does nothing.
 */
export function useOperatorTeamChatDisplay(): OperatorTeamChatDisplay {
  return useContext(OperatorTeamChatDisplayContext);
}

/** Whether the operator's Gravatar is shown, and the way to change it. Outside the provider: off, and a setter that does nothing. */
export function useOperatorGravatar(): OperatorGravatar {
  return useContext(OperatorGravatarContext);
}
