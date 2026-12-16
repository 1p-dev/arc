/**
 * One-time fill of the project of the phone lines registered before a line kept its own.
 *
 * A line's calls open chats that are filed under the line's project (`chat.ts`), so a line with none leaves them in the
 * Default Project and paying from its pool. A line registered earlier has no project of its own, but the vault item
 * that holds its key was made in the project it was registered in (`secrets.ts`), and that is the one fact that
 * survives. The fill copies it, and nothing else:
 *
 * - found: the line takes the item's project (a line that already has one is left alone);
 * - empty: the item is in no project, or the line has no key item: the line stays unset, which means Default;
 * - read fails: the line stays unset and the fill is not marked done, so the next start asks again. A project is never
 *   guessed, and a payer is never moved because a read failed.
 *
 * The Default Project is the same as unset, so it is not written.
 */
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { readVaultItemProjectId } from "../../vault/runtime.js";
import {
  listPhoneLines,
  markPhoneLineProjectBackfillDone,
  phoneLineProjectBackfillDone,
  setPhoneLineProjectIfUnset,
} from "./line-store.js";

const log = createSubsystemLogger("phone-lines");

export type PhoneLineProjectBackfillDeps = {
  listPhoneLines: typeof listPhoneLines;
  setPhoneLineProjectIfUnset: typeof setPhoneLineProjectIfUnset;
  readItemProjectId: (itemId: string) => string | undefined;
  isDone: () => boolean;
  markDone: () => void;
};

const DEFAULT_DEPS: PhoneLineProjectBackfillDeps = {
  listPhoneLines,
  setPhoneLineProjectIfUnset,
  readItemProjectId: readVaultItemProjectId,
  isDone: phoneLineProjectBackfillDone,
  markDone: markPhoneLineProjectBackfillDone,
};

export type PhoneLineProjectBackfill = { filled: number; empty: number; failed: number; skipped: boolean };

export function backfillPhoneLineProjects(deps: Partial<PhoneLineProjectBackfillDeps> = {}): PhoneLineProjectBackfill {
  const d = { ...DEFAULT_DEPS, ...deps };
  const result: PhoneLineProjectBackfill = { filled: 0, empty: 0, failed: 0, skipped: false };
  try {
    if (d.isDone()) {
      return { ...result, skipped: true };
    }
    for (const line of d.listPhoneLines()) {
      if (line.projectId) {
        continue;
      }
      if (!line.keyVaultItemId) {
        result.empty += 1;
        continue;
      }
      let projectId: string | undefined;
      try {
        projectId = d.readItemProjectId(line.keyVaultItemId);
      } catch (error) {
        result.failed += 1;
        log.warn(
          `evt=phone_line_project_backfill_read_failed line=${line.lineId} error=${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!projectId || projectId === DEFAULT_PROJECT_ID) {
        result.empty += 1;
        continue;
      }
      if (d.setPhoneLineProjectIfUnset(line.lineId, projectId)) {
        result.filled += 1;
      }
    }
    if (result.failed === 0) {
      d.markDone();
    }
  } catch (error) {
    // The store itself is unreadable: nothing is filled and nothing is marked, so the next start asks again.
    result.failed += 1;
    log.warn(`evt=phone_line_project_backfill_failed error=${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}
