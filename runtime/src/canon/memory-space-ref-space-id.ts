/**
 * The space id in a memory space ref, in the grammar of whoever keeps the
 * space, and in one spelling:
 *
 * - a fold space id by Fold's own rule (`isFoldSpaceId`: lower case already,
 *   so nothing is folded and an upper-case one is refused, as Fold refuses it);
 * - a Fold Community project id or a memory id as an opaque token of up to 128
 *   characters from `[A-Za-z0-9._-]`, which never reads as `.` or `..` and
 *   needs no escaping. Both are UUIDs today.
 *
 * A server space id that is a UUID is lower-cased, on parse and on format. A
 * UUID's hex digits are case-insensitive (RFC 9562, section 4: read in either
 * case, written in lower case), so `8D1E...` and `8d1e...` are one id, and
 * the ref already lower-cases its scheme and host for the same reason.
 * Lower-casing rather than refusing keeps a ref copied from a system that
 * prints upper case working. Any other token keeps its case, because it is
 * opaque and its keeper may tell the cases apart.
 */

import { isFoldSpaceId } from "../knowledge/fold-spaces/wire.js";
import { quoteWithoutControlCharacters } from "../shared/text/control-characters.js";
import { refRefused, type MemorySpaceRefResult } from "./memory-space-ref-error.js";

const SERVER_SPACE_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The canonical space id, or why it is not one for this scheme. `server` says
 * whether the scheme names a server (`MEMORY_SPACE_REF_SCHEMES`).
 */
export function checkRefSpaceId(scheme: string, server: boolean, id: unknown): MemorySpaceRefResult<string> {
  if (typeof id !== "string") {
    return refRefused("bad_space_id", `a ${scheme} ref names its space by an id, a string`);
  }
  if (!server) {
    return isFoldSpaceId(id)
      ? { ok: true, value: id }
      : refRefused("bad_space_id", `not a ${scheme} space id: ${quoteWithoutControlCharacters(id)}`);
  }
  if (!SERVER_SPACE_ID.test(id)) {
    return refRefused("bad_space_id", `not a ${scheme} space id: ${quoteWithoutControlCharacters(id)}`);
  }
  return { ok: true, value: UUID.test(id) ? id.toLowerCase() : id };
}
