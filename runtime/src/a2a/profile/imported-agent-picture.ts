/**
 * An imported agent's picture, on its contact card (operator ruling,
 * 2026-10-27: "yes a2a agents get cards in the same round").
 *
 * WHERE IT IS KEPT. The copy this instance imported from the other side's
 * share card is stored under the CARD's key (`contactAvatarKey`), not the
 * local agent id it used to be keyed on, and the card's `avatarRef` names it
 * with `avatarSource` `peer`. Every reader then finds an imported agent's
 * picture the way it finds a local one's (`agents/identity-avatar.ts`).
 *
 * THE OPERATOR'S CHOICE WINS. A picture the operator chose for the agent on
 * the Contacts page is kept under the same key, so nothing from the peer is
 * written there while it stands: the registration, the card refresh and a
 * reply naming a new version all ask `importedAgentPictureSlot` first and
 * write only when it is not the operator's.
 *
 * The bytes have already been through the contact picture pipeline
 * (`picture-encode.ts`) by the fetch that brought them.
 */

import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { contactAvatarKey } from "../../flowdown/runtime/contact-avatar-key.js";
import { clearAgentCardAvatarRef, getContact, setAgentCardAvatarRef } from "../../flowdown/runtime/contacts.js";
import {
  a2aSharedAvatarPath,
  type A2aSharedAvatarType,
  findA2aSharedAvatar,
  writeA2aSharedAvatar,
} from "./avatar-store.js";

/** Where an imported agent's picture is kept, and whether the operator chose the one there. */
export type ImportedAgentPictureSlot = {
  contactId: string;
  key: string;
  operatorChosen: boolean;
  avatarRef?: string;
};

/** The imported agent's card's picture slot, or undefined when it has no card. */
export function importedAgentPictureSlot(localAgentId: string): ImportedAgentPictureSlot | undefined {
  const held = readAgentCardName(localAgentId);
  const card = held ? getContact(held.contactId) : null;
  if (!card) {
    return undefined;
  }
  return {
    contactId: card.id,
    key: contactAvatarKey(card.id),
    operatorChosen: card.avatarSource === "operator",
    ...(held?.avatarRef ? { avatarRef: held.avatarRef } : {}),
  };
}

/**
 * Put what the store holds under the card's key on the card, as the peer's
 * picture, or take the peer's picture off when the store holds none (the
 * other side withdrew it). The operator's choice is left as it is. Answers
 * the picture the card now shows.
 */
export function fileImportedAgentPicture(slot: ImportedAgentPictureSlot): string | undefined {
  if (slot.operatorChosen) {
    return slot.avatarRef;
  }
  const found = findA2aSharedAvatar(slot.key);
  if (!found) {
    clearAgentCardAvatarRef(slot.contactId, "peer");
    return undefined;
  }
  const avatarRef = a2aSharedAvatarPath(slot.key, found.modifiedMs);
  if (avatarRef !== slot.avatarRef) {
    setAgentCardAvatarRef(slot.contactId, { avatarRef, source: "peer", unlessOperator: true });
  }
  return avatarRef;
}

/**
 * The picture a share card arrived with, stored once the import has its card
 * (`pairing/outgoing.ts`). Nothing when the card is missing or the operator
 * already chose one.
 */
export async function storeImportedAgentPicture(params: {
  localAgentId: string;
  picture: { bytes: Buffer; type: A2aSharedAvatarType; version?: string };
}): Promise<void> {
  const slot = importedAgentPictureSlot(params.localAgentId);
  if (!slot || slot.operatorChosen) {
    return;
  }
  await writeA2aSharedAvatar({
    key: slot.key,
    bytes: params.picture.bytes,
    type: params.picture.type,
    // Which picture it is, so a later refresh or reply fetches it again only when it changes.
    ...(params.picture.version ? { version: params.picture.version } : {}),
  });
  fileImportedAgentPicture(slot);
}
