/**
 * A contact's short handle: the one id a model ever sees for a person or agent
 * in the directory (operator, 2026-09-23).
 *
 * `c-` and four lowercase Crockford base32 characters (`c-7kq2`), longer only
 * when a draw collides. The row id stays the internal key; the handle is what a
 * chat label shows, what `contacts_manage` accepts wherever it takes a contact,
 * and what the Connections page shows, so all three name one party the same
 * way. It never carries anything about how the party reached us: no session
 * key, conversation key, peer id or subject id.
 *
 * NEVER REUSED. Every handle ever issued is recorded in `contact_handles`, and
 * a draw is taken only if that insert succeeds, so a deleted contact's handle
 * cannot come back naming somebody else in an old transcript.
 */

import { randomInt } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** Crockford's alphabet, lowercase: no i, l, o or u to misread. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** What a handle looks like, and nothing else does. */
export const CONTACT_HANDLE_PATTERN = /^c-[0-9a-hjkmnp-tv-z]{4,6}$/;

/** Four characters first; a collision moves to five, then six. */
const DRAW_LENGTHS = [4, 4, 5, 5, 6, 6, 6, 6];

function draw(length: number): string {
  let out = "c-";
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[randomInt(ALPHABET.length)];
  }
  return out;
}

/**
 * Issue a handle nobody has ever held. The unique key of `contact_handles` is
 * the arbiter, so two writers drawing the same one cannot both get it.
 */
export function issueContactHandle(db: DatabaseSync, now: string = new Date().toISOString()): string {
  const insert = db.prepare("INSERT OR IGNORE INTO contact_handles (handle, issuedAt) VALUES (?, ?)");
  for (const length of DRAW_LENGTHS) {
    const handle = draw(length);
    if (Number(insert.run(handle, now).changes) === 1) {
      return handle;
    }
  }
  throw new Error("could not issue a contact handle");
}
