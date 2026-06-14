import type { SessionEntry } from "../../config/sessions.js";
import { mutateSessionStoreEntry, upsertSessionStoreEntry } from "../../config/sessions.js";
import { applyAbortCutoffToSessionEntry, type AbortCutoff } from "./abort-cutoff.js";
import type { CommandHandler } from "./commands-types.js";

type CommandParams = Parameters<CommandHandler>[0];

export async function persistSessionEntry(params: CommandParams): Promise<boolean> {
  if (!params.sessionEntry || !params.sessionStore || !params.sessionKey) {
    return false;
  }
  params.sessionEntry.updatedAt = Date.now();
  params.sessionStore[params.sessionKey] = params.sessionEntry;
  if (params.storePath) {
    // Point write (full replace, O(1)) instead of a whole-store read-modify-write.
    await upsertSessionStoreEntry({
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      entry: params.sessionEntry,
    });
  }
  return true;
}

export async function persistAbortTargetEntry(params: {
  entry?: SessionEntry;
  key?: string;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
  abortCutoff?: AbortCutoff;
}): Promise<boolean> {
  const { entry, key, sessionStore, storePath, abortCutoff } = params;
  if (!entry || !key || !sessionStore) {
    return false;
  }

  // B4: mutate the passed entry IN PLACE -- the abort stop-hook reads this same
  // object (abortTarget.entry) later in the turn, so the alias must be preserved.
  entry.abortedLastRun = true;
  applyAbortCutoffToSessionEntry(entry, abortCutoff);
  entry.updatedAt = Date.now();
  sessionStore[key] = entry;

  if (storePath) {
    // Point write (merge-aware) instead of a whole-store read-modify-write.
    await mutateSessionStoreEntry({
      storePath,
      sessionKey: key,
      mutate: (existing) => {
        const nextEntry = existing ?? entry;
        nextEntry.abortedLastRun = true;
        applyAbortCutoffToSessionEntry(nextEntry, abortCutoff);
        nextEntry.updatedAt = Date.now();
        return nextEntry;
      },
    });
  }

  return true;
}
