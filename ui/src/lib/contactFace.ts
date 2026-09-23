/**
 * A CONTACT'S FACE: the one rule, for every place a contact is drawn (the
 * People & agents tab, the Contacts page's rows and its editor).
 *
 * Their picture when the runtime filed one (a path of ours, never a URL: a
 * contact's picture came from a peer or from the operator's upload, and
 * anything but our own path would be a request to somebody else's host).
 * Without one, a person is the anonymous person and an agent a generated face
 * seeded on the contact id, the one id that is this party's alone. A name is
 * not (two Betsys), and a rename must not change a face.
 *
 * The answer is the subject `getAgentAvatarUrl` and `handleAvatarError` take,
 * so the fallback on a failed load is the same face the rule would have drawn.
 * `lib/remoteAuthorPresentation.ts` seeds a filed speaker the same way
 * (`contact:<id>`), so one party has one face in a chat and on these pages.
 */

import { isLocalAvatarRef } from "./localAvatarRef";

export type ContactFaceSource = {
  id: string;
  displayName: string;
  /** An agent rather than a person. Absent reads as a person, who is never given a made-up face. */
  isAgent?: boolean;
  avatarRef?: string | null;
};

export type ContactFaceSubject = {
  id: string;
  name: string;
  person: boolean;
  identity?: { name: string; avatarUrl: string };
};

export function contactFace(contact: ContactFaceSource): ContactFaceSubject {
  const picture = isLocalAvatarRef(contact.avatarRef) ? contact.avatarRef : undefined;
  return {
    id: `contact:${contact.id}`,
    name: contact.displayName,
    person: contact.isAgent !== true,
    ...(picture ? { identity: { name: contact.displayName, avatarUrl: picture } } : {}),
  };
}
