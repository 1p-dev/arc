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
  /** Generation that must still own the key; null means the key must still be absent. */
  expectedSessionId?: string | null;
}): Promise<{ sessionFile: string; sessionEntry: SessionEntry }> {
  const { sessionId, sessionKey, sessionStore, storePath } = params;
  const existingEntry =
    params.sessionEntry ?? sessionStore[sessionKey] ?? getSessionEntry(storePath, sessionKey);
  const baseEntry = existingEntry ?? {
    sessionId,
    easySessionVersion: CURRENT_EASY_SESSION_VERSION,
    updatedAt: Date.now(),
  };
  const expectedSessionId =
    params.expectedSessionId === undefined
      ? (existingEntry?.sessionId ?? null)
      : params.expectedSessionId;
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
  if (
    baseEntry.sessionId !== sessionId ||
    baseEntry.sessionFile !== sessionFile ||
    expectedSessionId !== sessionId
  ) {
    // Keep the caller's in-memory map consistent, then persist this one key as an
    // O(1) point write instead of reconciling the whole store on the per-message
    // path. (Maintenance does not run on a point write, which is the intended
    // behaviour here -- this is not a maintenance pass.)
    const saved = await mutateSessionStoreEntry({
      storePath,
      sessionKey,
      mutate: (existing) => {
        const actualSessionId = existing?.sessionId ?? null;
        const alreadyApplied =
          actualSessionId === sessionId && existing?.sessionFile === sessionFile;
        if (actualSessionId !== expectedSessionId && !alreadyApplied) {
          throw new Error(
            `session generation changed before transcript binding (${expectedSessionId ?? "missing"} -> ${actualSessionId ?? "missing"})`,
          );
        }
        if (
          !alreadyApplied &&
          actualSessionId === expectedSessionId &&
          expectedSessionId === sessionId &&
          existingEntry &&
          existing?.sessionFile !== existingEntry.sessionFile
        ) {
          throw new Error("session transcript changed before transcript binding");
        }
        // persistedEntry is built from a caller snapshot, so preserve the live
        // loadedTools/loadedSkills (a tool may have loaded mid-run). See
        // merge-load-state.ts.
        return mergeSessionEntryPreservingLoadState(existing, persistedEntry);
      },
    });
    const sessionEntry = saved ?? persistedEntry;
    sessionStore[sessionKey] = sessionEntry;
    return { sessionFile, sessionEntry };
  }
  const liveEntry = getSessionEntry(storePath, sessionKey);
  if (liveEntry?.sessionId !== sessionId) {
    throw new Error(
      `session generation changed before transcript binding (${sessionId} -> ${liveEntry?.sessionId ?? "missing"})`,
    );
  }
  const liveSessionFile = resolveSessionFilePath(sessionId, liveEntry, {
    agentId: params.agentId,
    sessionsDir: params.sessionsDir,
  });
  if (liveSessionFile !== sessionFile) {
    throw new Error("session transcript changed before transcript binding");
  }
  sessionStore[sessionKey] = persistedEntry;
  return { sessionFile, sessionEntry: persistedEntry };
}
