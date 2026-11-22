// A contact's own picture travels with its contact (operator ruling,
// 2026-10-27: card pictures travel with backups and agent packs).
//
// WHICH PICTURES. The shared store keeps two kinds of file, and
// `isContactAvatarKey` is the one rule between them: a contact's own picture
// (an agent card's, the operator card's, one the operator gave a contact),
// which travels, and caches this instance fills again by itself (peers'
// pictures, share-link previews), which the census leaves on the target. A
// contact shows its own key's picture, or, after a merge, the one kept under
// the key of the contact merged into it (`mergeContacts` in contacts.ts).
//
// WHERE. Beside the contact list's bundle, as
// `contactLists/<segment>/pictures/<the contact's key><ext>`, never as a file
// of the instance part: the contact list's applier may give a contact a new
// id, and the picture follows it to the key of that id. The bundle lists the
// contacts whose picture is beside it (`pictures`).
//
// ON THE WAY IN, nothing a row or the archive says is trusted. A picture is
// read only for a contact the bundle restores, from a name derived from that
// contact's id, and re-encoded (`stored-pictures.ts`). The row's own
// `avatarRef` is kept only when it is a cache picture or a picture this
// contact may show on this instance (`restoredContactAvatar`): a path outside
// the store, or another contact's picture, is cleared.

import { a2aSharedAvatarKeyOfPath, findA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { AGENT_PICTURE_MAX_EDGE } from "../agents/avatar-sizes.js";
import { AGENT_CARD_PICTURE_DIGEST_KEY } from "../flowdown/runtime/agent-card-names.js";
import { contactAvatarKey, isContactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import type { ContactAvatarSource } from "../flowdown/runtime/types.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import type { ApplyContext } from "./apply-types.js";
import { appendStoredPicture, fileRestoredPicture, readStagedPicture } from "./stored-pictures.js";
import type { ZipPartWriter } from "./zip-stream.js";

/** The folder beside a contact list's bundle its contacts' pictures travel in. */
export const CONTACT_LIST_PICTURES_DIR = "pictures";

/** A contact as a list's bundle holds it: every column of its row. */
export type ContactRow = Record<string, unknown>;

function idOf(row: ContactRow): string {
  return textFromUnknown(row.id ?? "");
}

/** Whether the row is a card of one of this installation's own agents (`isAgent`, kind `team`), not an imported agent's or a person's. */
function isLocalAgentCard(row: ContactRow | undefined): boolean {
  return Number(row?.isAgent) === 1 && row?.kind === "team";
}

/**
 * Whose picture each contact key is, by contact id: a contact's own key is
 * its own, and the key of a contact merged into another is the one it went
 * into. One pass and one hash a row, so a bundle of any shape costs linear
 * time: a list is an archive the operator uploads, and a quadratic walk over
 * a crafted one held the gateway's event loop for minutes (review,
 * 2026-10-27). A row with no id or a repeated id counts once (the first), and
 * one that names itself as what it went into counts as not merged. `idHere`
 * maps a bundle id to its id on this instance.
 */
function pictureKeyOwners(contacts: readonly ContactRow[], idHere: (id: string) => string): Map<string, string> {
  const owners = new Map<string, string>();
  const seen = new Set<string>();
  for (const row of contacts) {
    const id = idOf(row);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const into = typeof row.mergedInto === "string" && row.mergedInto && row.mergedInto !== id ? row.mergedInto : id;
    owners.set(contactAvatarKey(idHere(id)), idHere(into));
  }
  return owners;
}

const sameId = (id: string) => id;

/**
 * Append the picture of every live contact in the list that shows one of its
 * own, beside the bundle at `bundleDir`. Answers the ids of the contacts whose
 * picture is there.
 */
export async function packContactListPictures(
  contacts: readonly ContactRow[],
  bundleDir: string,
  writer: ZipPartWriter,
): Promise<string[]> {
  const owners = pictureKeyOwners(contacts, sameId);
  const carried: string[] = [];
  for (const row of contacts) {
    await yieldTurnIfDue();
    // A merged contact shows nothing: what it brought shows on the contact it went into.
    if (typeof row.mergedInto === "string" && row.mergedInto) {
      continue;
    }
    const id = idOf(row);
    const key = a2aSharedAvatarKeyOfPath(row.avatarRef);
    if (!id || !key || owners.get(key) !== id) {
      continue;
    }
    const name = await appendStoredPicture(
      writer,
      key,
      `${bundleDir}/${CONTACT_LIST_PICTURES_DIR}/${contactAvatarKey(id)}`,
    );
    if (name) {
      carried.push(id);
    }
  }
  return carried;
}

/** The picture columns a restored contact row is written with. */
export type RestoredContactAvatar = {
  avatarRef: string | null;
  avatarSource: ContactAvatarSource | null;
  metadata: unknown;
};

function avatarSourceOf(value: unknown): ContactAvatarSource {
  return value === "operator" || value === "platform" ? value : "peer";
}

/** The row's metadata without the digest of what its picture was made from, which goes with the picture. */
function withoutPictureDigest(metadata: unknown): unknown {
  if (typeof metadata !== "string") {
    return metadata;
  }
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !(AGENT_CARD_PICTURE_DIGEST_KEY in parsed)) {
      return metadata;
    }
    const { [AGENT_CARD_PICTURE_DIGEST_KEY]: _dropped, ...rest } = parsed as Record<string, unknown>;
    return JSON.stringify(rest);
  } catch {
    return metadata;
  }
}

/**
 * What a restored contact row may name as its picture. Pure.
 *
 * - `filed`: the picture that travelled with it, now under its own key here.
 * - A contact's key: kept only when `owns` says it is this contact's (its
 *   own, or one merged into it, by their ids on this instance) and the store
 *   holds it, as on the instance the list came from. Any other contact's key
 *   names that contact's picture here, or nobody's.
 * - Anything else is cleared: a cache picture (a peer's, a share preview, an
 *   imported agent's old copy), which a row could name whatever its relation
 *   to that peer and which does not travel, so this instance fetches the
 *   contact's picture again on its next exchange; a path outside the store;
 *   a web address.
 *
 * A cleared picture takes the card's record of what it was made from with
 * it, so a built-in agent's picture is filed again from its asset on the next
 * boot rather than read as unchanged.
 */
export function restoredContactAvatar(params: {
  row: ContactRow;
  filed?: string;
  owns: (key: string) => boolean;
  stored: (key: string) => boolean;
}): RestoredContactAvatar {
  const { row } = params;
  const source = avatarSourceOf(row.avatarSource);
  if (params.filed) {
    return { avatarRef: params.filed, avatarSource: source, metadata: row.metadata };
  }
  const ref = typeof row.avatarRef === "string" ? row.avatarRef : null;
  const key = a2aSharedAvatarKeyOfPath(ref);
  const kept = ref !== null && key !== null && isContactAvatarKey(key) && params.owns(key) && params.stored(key);
  return kept
    ? { avatarRef: ref, avatarSource: source, metadata: row.metadata }
    : { avatarRef: null, avatarSource: null, metadata: withoutPictureDigest(row.metadata) };
}

/**
 * Rows of contacts restored without their pictures, keeping their ids (the
 * instance part's contacts in no list): each with only a picture it may show
 * here (`restoredContactAvatar`).
 */
export function withRestoredContactAvatars(rows: readonly ContactRow[]): ContactRow[] {
  const owners = pictureKeyOwners(rows, sameId);
  const stored = (key: string) => findA2aSharedAvatar(key) !== null;
  return rows.map((row) => {
    const id = idOf(row);
    return { ...row, ...restoredContactAvatar({ row, owns: (key) => owners.get(key) === id, stored }) };
  });
}

/**
 * File the pictures that travelled with a list's contacts under their keys on
 * this instance, and answer the picture columns of every contact in the
 * bundle, by its id in the bundle. `bundleDir` is the bundle's folder in the
 * archive (`contactLists/<segment>`); `targetIdOf` maps a contact's id in the
 * bundle to its id here.
 */
export async function restoreContactListPictures(params: {
  ctx: Pick<ApplyContext, "fsUndo" | "stagingDir">;
  listId: string;
  bundleDir: string;
  contacts: readonly ContactRow[];
  carried: unknown;
  targetIdOf: (sourceId: string) => string;
}): Promise<Map<string, RestoredContactAvatar>> {
  const inBundle = new Set(params.contacts.map(idOf));
  const carried = new Set(
    (Array.isArray(params.carried) ? params.carried : []).filter(
      (id): id is string => typeof id === "string" && inBundle.has(id),
    ),
  );
  const rows = new Map(params.contacts.map((row) => [idOf(row), row]));
  const filed = new Map<string, string>();
  let refused = 0;
  for (const sourceId of carried) {
    await yieldTurnIfDue();
    const bytes = await readStagedPicture(
      params.ctx.stagingDir,
      `${params.bundleDir}/${CONTACT_LIST_PICTURES_DIR}/${contactAvatarKey(sourceId)}`,
    );
    const path = bytes
      ? await fileRestoredPicture(
          params.ctx,
          contactAvatarKey(params.targetIdOf(sourceId)),
          bytes,
          // A local agent's card keeps its full-size picture; everyone else's stays at the size that goes out.
          isLocalAgentCard(rows.get(sourceId)) ? AGENT_PICTURE_MAX_EDGE : undefined,
        )
      : null;
    if (path) {
      filed.set(sourceId, path);
    } else {
      refused += 1;
    }
  }
  const owners = pictureKeyOwners(params.contacts, params.targetIdOf);
  const stored = (key: string) => findA2aSharedAvatar(key) !== null;
  const restored = new Map<string, RestoredContactAvatar>();
  let cleared = 0;
  for (const row of params.contacts) {
    await yieldTurnIfDue();
    const sourceId = idOf(row);
    const idHere = params.targetIdOf(sourceId);
    const avatar = restoredContactAvatar({
      row,
      filed: filed.get(sourceId),
      owns: (key) => owners.get(key) === idHere,
      stored,
    });
    if (avatar.avatarRef === null && typeof row.avatarRef === "string" && row.avatarRef) {
      cleared += 1;
    }
    restored.set(sourceId, avatar);
  }
  if (carried.size > 0 || cleared > 0) {
    const fields = { evt: "contact-pictures-restored", list: params.listId, filed: filed.size, refused, cleared };
    if (refused > 0) {
      getTaggedLogger("backup-import").warn(fields, "contact pictures restored; some were not images a card keeps");
    } else {
      getTaggedLogger("backup-import").info(fields, "contact pictures restored");
    }
  }
  return restored;
}
