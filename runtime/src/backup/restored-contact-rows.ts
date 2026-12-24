// Which contacts the instance part's row dumps may write: contacts in no list,
// and their channels, which is all the census dumps there. A contact in a list
// travels with its list (`contactListApplier`), so a dumped row never adds to a
// list of this instance and never replaces a contact or a channel one holds.
//
// A leaf, so the boot step that reads it stays light.

import type { DatabaseSync } from "node:sqlite";

type Row = Record<string, unknown>;

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function isListHere(db: DatabaseSync, listId: string): boolean {
  return db.prepare("SELECT 1 FROM contact_lists WHERE id = ?").get(listId) !== undefined;
}

/**
 * Where a dumped contact was merged into, as it may be written: a contact in no
 * list, or one not here yet, since the dump may hold it further down. The lists
 * are restored before these rows, so a contact in a list is here already.
 */
function mergeTargetOf(db: DatabaseSync, row: Row): string | null {
  const into = textOf(row.mergedInto);
  if (!into) {
    return null;
  }
  const target = db.prepare("SELECT listId FROM contacts WHERE id = ?").get(into) as { listId: string } | undefined;
  return target && isListHere(db, target.listId) ? null : into;
}

/** The dumped contact as it may be written, or null when it is not one in no list. */
export function admitRestoredContactRow(db: DatabaseSync, row: Row): Row | null {
  const id = textOf(row.id);
  const listId = textOf(row.listId);
  if (!id || !listId || isListHere(db, listId)) {
    return null;
  }
  const held = db.prepare("SELECT listId FROM contacts WHERE id = ?").get(id) as { listId: string } | undefined;
  if (held && isListHere(db, held.listId)) {
    return null;
  }
  // A handle is unique, and the insert replaces: one another contact has is
  // dropped, and a new one is issued on the first read.
  const handleTaken =
    typeof row.handle === "string" &&
    db.prepare("SELECT 1 FROM contacts WHERE handle = ? AND id <> ?").get(row.handle, id) !== undefined;
  return {
    ...row,
    ...(handleTaken ? { handle: null } : {}),
    ...("mergedInto" in row ? { mergedInto: mergeTargetOf(db, row) } : {}),
  };
}

/** The dumped channel as it may be written, in its contact's list, or null when its contact is not one in no list. */
export function admitRestoredContactChannelRow(db: DatabaseSync, row: Row): Row | null {
  const id = textOf(row.id);
  const listOf = db.prepare("SELECT listId FROM contacts WHERE id = ?");
  const contact = listOf.get(textOf(row.contactId)) as { listId: string } | undefined;
  if (!id || !contact || isListHere(db, contact.listId)) {
    return null;
  }
  const held = db.prepare("SELECT contactId FROM contact_channels WHERE id = ?").get(id) as
    | { contactId: string }
    | undefined;
  const holder = held ? (listOf.get(held.contactId) as { listId: string } | undefined) : undefined;
  if (holder && isListHere(db, holder.listId)) {
    return null;
  }
  return { ...row, listId: contact.listId };
}
