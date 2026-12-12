/**
 * Session store I/O for `SessionEntry.searchedRepos` (`searched-repos-record.ts`
 * holds the pure helpers). Always fail-open: a store write failure never breaks
 * a search, and a read failure falls back to an empty list (`Repos searched: none`).
 */

import { SessionStore, updateSessionStoreEntry } from "../config/sessions.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { mergeSearchedRepos } from "./searched-repos-record.js";

const log = createSubsystemLogger("context-search");

export type SearchedReposRecordContext = {
  agentId?: string;
  sessionKey?: string;
};

export type SearchedReposRecordOptions = {
  /** Override store path for isolated tests; defaults to the session's resolved store. */
  storePath?: string;
};

/**
 * Record repository memory spaces that actually answered a `context_search` on
 * this session's entry via a locked partial update (never overwritten by stale
 * run-start lifecycle snapshots).
 */
export async function recordSessionSearchedRepos(
  ctx: SearchedReposRecordContext,
  repos: readonly string[],
  options: SearchedReposRecordOptions = {},
): Promise<void> {
  if (!ctx.sessionKey || repos.length === 0) {
    return;
  }
  try {
    if (options.storePath) {
      await SessionStore.update(options.storePath, ctx.sessionKey, async (existing) => {
        const next = mergeSearchedRepos(existing.searchedRepos, repos);
        return next ? { searchedRepos: next } : null;
      });
      return;
    }
    const loaded = loadSessionEntry(ctx.sessionKey);
    if (!loaded.entry) {
      return;
    }
    await updateSessionStoreEntry({
      storePath: loaded.storePath,
      sessionKey: loaded.canonicalKey,
      update: async (existing) => {
        const next = mergeSearchedRepos(existing.searchedRepos, repos);
        return next ? { searchedRepos: next } : null;
      },
    });
  } catch (error) {
    log.warn("searched-repos record not written; report footer may omit a searched repo", {
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Read the repository memory spaces that answered a search in this session. */
export function readSessionSearchedRepos(
  sessionKey: string | undefined,
  options: SearchedReposRecordOptions = {},
): string[] {
  if (!sessionKey) {
    return [];
  }
  try {
    const entry = options.storePath
      ? SessionStore.get(options.storePath, sessionKey)
      : loadSessionEntry(sessionKey).entry;
    return Array.isArray(entry?.searchedRepos) ? [...entry.searchedRepos] : [];
  } catch (error) {
    log.warn("searched-repos record unreadable; reporting none", {
      sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
