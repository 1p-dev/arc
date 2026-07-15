import { mergeSessionEntryPreservingLoadState } from "./merge-load-state.js";
import { resolveSessionFilePath } from "./paths.js";
import { getSessionEntry, mutateSessionStoreEntry } from "./store.js";
import { CURRENT_EASY_SESSION_VERSION, type SessionEntry } from "./types.js";

export async function resolveAndPersistSessionFile(params: {
  sessionId: string;
  sessionKey: string;
  sessionStore: Record<string, SessionEntry>;
  storePath: string;
  sessionEntry?: SessionEntry;
  agentId?: string;
  sessionsDir?: string;
  fallbackSessionFile?: string;
  activeSessionKey?: string;
}): Promise<{ sessionFile: string; sessionEntry: SessionEntry }> {
  const { sessionId, sessionKey, sessionStore, storePath } = params;
  const existingEntry =
    params.sessionEntry ?? sessionStore[sessionKey] ?? getSessionEntry(storePath, sessionKey);
  const baseEntry = existingEntry ?? {
    sessionId,
    easySessionVersion: CURRENT_EASY_SESSION_VERSION,
    updatedAt: Date.now(),
  };
  const fallbackSessionFile = params.fallbackSessionFile?.trim();
  const entryForResolve =
    !baseEntry.sessionFile && fallbackSessionFile
      ? { ...baseEntry, sessionFile: fallbackSessionFile }
      : baseEntry;
  const sessionFile = resolveSessionFilePath(sessionId, entryForResolve, {
    agentId: params.agentId,
    sessionsDir: params.sessionsDir,
  });
  const persistedEntry: SessionEntry = {
    ...baseEntry,
    sessionId,
    updatedAt: Date.now(),
    sessionFile,
  };
  if (baseEntry.sessionId !== sessionId || baseEntry.sessionFile !== sessionFile) {
    // Keep the caller's in-memory map consistent, then persist this one key as an
    // O(1) point write instead of reconciling the whole store on the per-message
    // path. (Maintenance does not run on a point write, which is the intended
    // behaviour here -- this is not a maintenance pass.)
    sessionStore[sessionKey] = persistedEntry;
    // persistedEntry is built from a caller snapshot, so preserve the live
    // loadedTools/loadedSkills (a tool may have loaded mid-run). See
    // merge-load-state.ts.
    await mutateSessionStoreEntry({
      storePath,
      sessionKey,
      mutate: (existing) => mergeSessionEntryPreservingLoadState(existing, persistedEntry),
    });
    return { sessionFile, sessionEntry: persistedEntry };
  }
  sessionStore[sessionKey] = persistedEntry;
  return { sessionFile, sessionEntry: persistedEntry };
}
