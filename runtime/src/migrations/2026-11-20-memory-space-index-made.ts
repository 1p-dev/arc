/**
 * Say which index each Memory Space that predates the registry of memory
 * spaces made, once.
 *
 * WHY. Deleting a Space, an agent or a Space's Fold project deletes only the
 * index the instance made for that Space (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md, "One
 * registry"). The registry records that as the instance makes one; a Space
 * made before the registry existed had nowhere to say it. An adversarial
 * review (2026-11-20) found the first rule, "its bound project carries a slug
 * the instance gives one", deleted indexes the instance never made: a Space
 * bound to someone else's project of that name, on register or first read as
 * well as at boot.
 *
 * WHAT IT DOES. For every Space with a bound project and no index recorded, it
 * records the bound project as made here only when the root Fold answered for
 * that project is the Space's own indexed root
 * (`memory-space-registry/legacy-index-made.ts`, which says why and how the
 * paths are compared). Everything else stays recorded as made nowhere, so it
 * is adopted and never deleted from here.
 *
 * A Space whose row cannot be read (its endpoint is not a URL) is left as
 * made nowhere and logged once (`evt=memory_space_index_made_skipped`): one
 * bad row never fails the pass for every Space.
 *
 * WHAT IT DOES NOT. Run again, or on a register or a read: from this boot on,
 * only the attach that makes an index records it. Touch Fold, or any binding.
 *
 * Runs before the boot's level (`projects/entity-links.ts`), inside the
 * runner's transaction on 1p.db; orchestration.db is only read.
 */

import { legacyIndexMadeUpdates, recordLegacyIndexMade } from "../memory-space-registry/legacy-index-made.js";
import type { PlayerOneMigration } from "./types.js";

export const MEMORY_SPACE_INDEX_MADE_ID = "2026-11-20-memory-space-index-made";

/** The stable name of the line that says how many Spaces were recorded as having made their index. */
export const MEMORY_SPACE_INDEX_MADE_EVENT = "memory_space_index_made";

/** The stable name of the line for one Space whose row could not be read, left as made nowhere. */
export const MEMORY_SPACE_INDEX_MADE_SKIPPED_EVENT = "memory_space_index_made_skipped";

export const migration: PlayerOneMigration = {
  id: MEMORY_SPACE_INDEX_MADE_ID,
  introducedIn: "4.0.38",
  kind: "boot-once",
  run: ({ log }) => {
    // One Space with a row it cannot read (a malformed endpoint) is skipped as
    // made nowhere and said once; the others are decided as usual.
    const updates = legacyIndexMadeUpdates((skip) =>
      log.warn(
        `evt=${MEMORY_SPACE_INDEX_MADE_SKIPPED_EVENT} memory=${skip.memoryId} reason=${JSON.stringify(skip.reason.slice(0, 120))}: its row could not be read, so its index is recorded as made nowhere and is never deleted from here`,
      ),
    );
    recordLegacyIndexMade(updates);
    log.info(
      `evt=${MEMORY_SPACE_INDEX_MADE_EVENT} recorded=${updates.length}: each Memory Space whose bound index covers exactly its own files is recorded as having made it`,
    );
  },
  verify: () => legacyIndexMadeUpdates().length === 0,
};
