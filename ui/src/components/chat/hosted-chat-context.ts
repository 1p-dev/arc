// What the thread and the composer know about a SHARED chat: one another
// instance started with a local agent. It is a team chat: the owner of this
// instance talks to their agent in it, the agent's words stay here, and the
// other side sees only what the agent sends them (`lib/a2a-connections`).
//
// Null for every other chat, and that null is what keeps them unchanged: the
// line under the composer, the name a send to the other side goes under and the
// connection's label beside a peer's name are all drawn from this value and
// from nothing else.
//
// A module of its own rather than another context inside AgentRuntimeProvider,
// which is past 1,600 lines (operator ruling 2026-09-19: an existing file over
// about 500 lines gets an extracted module, not an append).
import { createContext, useContext } from "react";

import type { RemoteSpeakerContact } from "@/lib/remoteContacts";

export type HostedChatView = {
  /** The chat's own agent, by the roster's name. */
  agentName: string;
  /**
   * What THIS instance calls the installation on the other side of this chat:
   * the connection's label, else the page's generic name for another
   * installation. Never a name the other side claims.
   */
  otherSideName: string;
  /**
   * How many other sides the chat has: its conversations with somebody from
   * outside, counted from `session.participants.get` (speakers who share a
   * conversation are one side). A team room has two or more. One until the
   * participants have been read, and for a chat nobody has spoken in yet.
   */
  otherSideCount: number;
  /**
   * What THIS instance calls each connected installation, by peer id. Known
   * locally and never sent by the peer. Empty until the list has been read, and
   * a peer missing from it simply shows no label.
   */
  connectionLabels: ReadonlyMap<string, string>;
  /**
   * Each remote speaker's contact, by `remoteSpeakerKey`: the name the chat
   * draws them by (the contact's current one), whether they are verified, and
   * where the contact opens. Read with `session.participants.get` when the chat
   * opens. Empty until then, and a speaker missing from it keeps the name their
   * row was stored with.
   */
  speakerContacts: ReadonlyMap<string, RemoteSpeakerContact>;
  /**
   * The roster says this chat's agent is sandboxed. Such a chat still crosses by
   * the agent's reply, so "sees only what it sends them" would be false there,
   * and the owner's door into it is shut. The line under the composer is not
   * drawn.
   */
  agentSandboxed: boolean;
  /**
   * The runtime's own sentence, once it has refused the owner's message in this
   * chat (`no_return_channel`). Drawn under the composer in place of the line.
   */
  ownerRefusal: string | null;
};

export const HostedChatContext = createContext<HostedChatView | null>(null);

export function useHostedChat(): HostedChatView | null {
  return useContext(HostedChatContext);
}
