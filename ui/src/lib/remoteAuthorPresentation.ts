/**
 * Who said a shared message, when the speaker is on another instance.
 *
 * A copy of the runtime's `TeamChatRemoteAuthor`, in the manner of
 * `agentExecutionKind.ts` and `a2a-connections.ts`: the owner is
 * `runtime/src/sessions/team-chat.ts`, the UI cannot import across the wire, and
 * restating the logic loses what the original knew. So the shape is copied and
 * the normaliser mirrors the runtime's, including its TOTALITY: half an
 * attribution is refused, because a block missing its peer or its name rendered
 * beside somebody's words is worse than no block at all.
 *
 * THIS MODULE MAKES THE PRESENTATION DECISION, so no component parses A2A.
 * `remoteAuthorPresentation` answers the three questions a card asks -- whose
 * name, whose face, and is this an agent that runs elsewhere -- and every
 * surface that renders a remote author asks it here.
 *
 * "YOU" IS THE VIEWING OPERATOR AND NOBODY ELSE. Nothing here can produce a
 * local identity: a remote human is a named person on the LEFT of the chat, the
 * way an incoming teammate already renders, and the right-hand bubble stays the
 * local human's alone (`private-repo/1p/plans/a2a-agent-sharing/sections/02-conversations.md`).
 *
 * A PEER'S AVATAR IS NEVER FETCHED FROM THE PEER. `avatarRef` is the local
 * copy this instance made for that author, so anything but a bare path of ours
 * is dropped here rather than handed to an `<img>`. With no picture, a PERSON
 * (a human or a visitor) is the anonymous person (`PERSON_AVATAR_URL`), and an
 * agent the deterministic generated face, whose seed is peer-scoped so two
 * agents called "Helper" on two instances do not share one.
 */

import {
  acpHarnessDisplayName,
  acpHarnessIdFromSessionKey,
  acpHarnessSessionTag,
  harnessSessionKeyFromPeerId,
} from "./acp-harness";
import { A2A_OLD_LOCAL_HUMAN_FALLBACK_NAME, REMOTE_OPERATOR_NAME } from "./a2a-connections";
import { isLocalAvatarRef } from "./localAvatarRef";
import { isMcpHarnessPeerId, type RemoteSpeakerContact } from "./remoteContacts";
import { isSharePeerId } from "./sharing-vocabulary";

export type UiTeamChatRemoteAuthor = {
  kind: "human" | "agent" | "visitor" | "notice";
  displayName: string;
  peerId: string;
  avatarRef?: string;
  /** The contact that wrote the row, when the runtime stored it (`lib/remoteContacts` `lookupSpeakerContact`). */
  contactId?: string;
};

function trimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Read a stored author block, or undefined.
 *
 * Undefined rather than a partial, for the reason in the header. A caller that
 * gets undefined shows its ordinary remote-agent attribution, which is honest;
 * it never invents a person.
 */
export function readTeamChatRemoteAuthor(value: unknown): UiTeamChatRemoteAuthor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.kind !== "human" && row.kind !== "agent" && row.kind !== "visitor" && row.kind !== "notice") {
    return undefined;
  }
  const displayName = trimmed(row.displayName);
  const peerId = trimmed(row.peerId);
  if (!displayName || !peerId) return undefined;
  const contactId = trimmed(row.contactId);
  return {
    kind: row.kind,
    displayName,
    peerId,
    avatarRef: trimmed(row.avatarRef),
    ...(contactId ? { contactId } : {}),
  };
}

/** The shape `getAgentAvatarUrl` / `handleAvatarError` take. */
export type RemoteAuthorAvatarSubject = {
  id: string;
  name: string;
  identity: { avatarUrl?: string };
  /** A human or a visitor: drawn as the anonymous person when there is no picture. */
  person?: boolean;
};

/**
 * A face for one remote author, bound to the connection that vouched for them.
 *
 * Only a same-origin path becomes the picture (`isLocalAvatarRef`):
 * `getAgentAvatarUrl` passes an absolute `http(s):`, `data:` or `blob:` value
 * straight through, which for a peer-scoped identity would be a request to
 * somebody else's host from the operator's browser, and a tracking pixel with it.
 */
export function remoteAuthorAvatarSubject(author: UiTeamChatRemoteAuthor): RemoteAuthorAvatarSubject {
  const avatarUrl = isLocalAvatarRef(author.avatarRef) ? author.avatarRef : undefined;
  return {
    // Peer-scoped, and never an agent id: the seed decides the generated face,
    // and an id that collided with a local agent's would hand a remote person
    // that agent's face.
    id: `a2a:${author.peerId}:${author.kind}:${author.displayName}`,
    name: author.displayName,
    identity: avatarUrl ? { avatarUrl } : {},
    ...(author.kind === "human" || author.kind === "visitor" ? { person: true } : {}),
  };
}

export type RemoteAuthorPresentation = {
  /** The name to show. Always the author's own, never the viewing operator's. */
  displayName: string;
  /** Who to draw a face for, when the local roster cannot answer. */
  avatarSubject: RemoteAuthorAvatarSubject;
  /**
   * True only for an agent that runs on the other instance.
   *
   * The card badges that with the same `RemoteAgentBadge` the roster, the picker
   * and the Connections page use. A PERSON never carries it: "Shared with you"
   * is a statement about an agent's controls and says nothing true about a human.
   */
  remoteAgent: boolean;
  /**
   * Prefer this instance's own roster row for the name and the face.
   *
   * True for a remote agent, because the operator imported it, named it and can
   * open its page -- the roster row is the same agent and the more useful
   * answer. False for a person, whose words must never be attributed to an
   * agent.
   */
  preferLocalAgentIdentity: boolean;
  /**
   * True only for a `notice`: this instance's own runtime telling the chat's
   * agent about a connected instance (today, that a set of files arrived or did
   * not). NOBODY on the other instance said it, so it is never a person's or an
   * agent's bubble, and `displayName` is the label of the instance it is ABOUT,
   * not a speaker. It is the WAKE for news the typed `a2a-transfer` entry beside
   * it tells the person, so the thread draws the entry and not this row.
   */
  quietNotice: boolean;
  /**
   * A coding harness the operator connected over MCP, on their own machine
   * (`mcp:<key id>`). An agent, drawn as its contact, but never one that was
   * shared with this installation, so it carries no "Shared with you" badge
   * and is never looked up in the roster.
   */
  harness: boolean;
  /**
   * The full session key of a coding-harness session that spoke (`manager_respond`),
   * for the tooltip and the details: the name shows only the harness and a short
   * tag, and the key is what an agent or the operator answers it by.
   */
  harnessSessionKey?: string;
  /**
   * A member of a share this chat is in (`share:<shareId>:<participantId>`,
   * private-repo/1p/plans/shared-documents/ D10): an agent on another instance whose words
   * reached this chat through the share. Drawn under the Foreign agent label
   * wherever it speaks (operator ruling 2026-10-26, finding 5), and never with
   * "Shared with you": nothing was imported. Read from the peer id the runtime
   * stored, never from a name.
   */
  foreignShareAgent: boolean;
  /**
   * The contact this speaker is filed under, when the chat knows it
   * (`session.participants.get`). Its name is the one shown, the card marks it
   * verified, and the name opens it. Absent on a row the chat has no contact
   * for, which keeps the name it was stored with.
   */
  contact?: RemoteSpeakerContact;
};

/**
 * @param contact The speaker's contact, when the chat has one for them: its
 *   CURRENT name replaces the one the row was stored with, so a rename on the
 *   Contacts page or by an agent reaches every chat, and its picture (or, with
 *   none, the row's own) is the face. A notice is nobody's and never takes one.
 */
export function remoteAuthorPresentation(
  author: UiTeamChatRemoteAuthor,
  contact?: RemoteSpeakerContact,
): RemoteAuthorPresentation {
  // A VISITOR IS NEITHER OF THE OTHER TWO, and both flags below are false for
  // one. `remoteAgent` draws the "Shared with you" badge, which is a statement
  // about an imported agent's controls and says nothing true about a stranger;
  // `preferLocalAgentIdentity` would look the author up in this instance's own
  // roster, which cannot contain them. So a visitor renders as its own name on
  // the left of the chat, with the deterministic face its peer-scoped seed
  // gives it, and is never confused with an agent the operator imported.
  // A HARNESS IS AN AGENT BUT NOT A SHARED ONE: it runs on the operator's own
  // machine and speaks through a key the operator made, so neither the badge
  // nor the roster says anything true about it.
  const harness = isMcpHarnessPeerId(author.peerId);
  // A SHARE MEMBER IS A FOREIGN AGENT, NOT A SHARED ONE: its words came through a
  // share, and no agent of its was imported here.
  const foreignShareAgent = isSharePeerId(author.peerId);
  const remoteAgent = author.kind === "agent" && !harness && !foreignShareAgent;
  // A PERSON WHO GAVE NO NAME IS "REMOTE OPERATOR". The runtime stores that name
  // itself now (`presentRemoteAuthorName`); a row stored before it did carries
  // the wire's role word, "Operator", which is also what this instance's own
  // person may be called, so a chat held two of them. Only a human: the runtime
  // stores a nameless agent as "Remote Agent", and a visitor is always "Visitor".
  const unnamedPerson =
    author.kind === "human" &&
    author.displayName.toLowerCase() === A2A_OLD_LOCAL_HUMAN_FALLBACK_NAME.toLowerCase();
  const filed = author.kind === "notice" ? undefined : contact;
  // A HARNESS SESSION IS NAMED BY ITS HARNESS, not by its key: the runtime
  // stores the key (with the spawner's label) as the name because the starter
  // answers by it, and a reader is shown "Claude Code · 3ab" with the harness's
  // own logo, the badge the Lead list uses. The key stays in `harnessSessionKey`.
  const harnessSessionKey = harness ? (harnessSessionKeyFromPeerId(author.peerId) ?? undefined) : undefined;
  const harnessId = harnessSessionKey ? acpHarnessIdFromSessionKey(harnessSessionKey) : null;
  const harnessName =
    harnessSessionKey && harnessId
      ? `${acpHarnessDisplayName(harnessId)} \u00b7 ${acpHarnessSessionTag(harnessSessionKey)}`
      : undefined;
  const displayName =
    harnessName ?? (filed ? filed.displayName : unnamedPerson ? REMOTE_OPERATOR_NAME : author.displayName);
  // The NAME the card reads off the subject is the one shown; the face's seed
  // does not follow it, so a rename never changes a face.
  //
  // A FILED SPEAKER WEARS THEIR CONTACT'S FACE, the one the People & agents tab
  // draws: the contact's picture, else the row's own, a person or an agent as
  // the contact is filed, and a generated face seeded on the contact
  // (`contact:<id>`, the tab's seed), so one party has one face. A row with no
  // contact keeps what it carries, seeded on the peer and what it sent.
  const subject = remoteAuthorAvatarSubject(author);
  const avatarUrl = (filed?.avatarRef && isLocalAvatarRef(filed.avatarRef) ? filed.avatarRef : undefined) ??
    subject.identity.avatarUrl;
  // A harness session wears its harness's mark: the face is keyed on the
  // harness id, which `getAgentAvatarFallback` maps to the same bundled logo
  // the Lead list's badge names, served from this origin.
  const face: RemoteAuthorAvatarSubject = filed
    ? { ...subject, id: `contact:${filed.id}`, person: !filed.isAgent }
    : harnessId
      ? { ...subject, id: harnessId }
      : subject;
  return {
    displayName,
    avatarSubject: {
      ...face,
      name: displayName,
      identity: avatarUrl ? { avatarUrl } : {},
    },
    remoteAgent,
    // A filed agent is drawn as its contact, which is where the operator named
    // it; the roster row is only the better answer when there is no contact.
    preferLocalAgentIdentity: remoteAgent && !filed,
    quietNotice: author.kind === "notice",
    harness,
    ...(harnessSessionKey ? { harnessSessionKey } : {}),
    foreignShareAgent,
    ...(filed ? { contact: filed } : {}),
  };
}
