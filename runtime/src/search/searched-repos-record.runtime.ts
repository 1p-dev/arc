/**
 * Session store I/O for `SessionEntry.searchedRepos` (`searched-repos-record.ts`
 * holds the pure helpers). Always fail-open: a store write failure never breaks
 * a search, and a read failure falls back to an empty list (`Repos searched: none`).
 *
 * Uses `resolveStorePath` + `loadConfig` directly (mirroring `acp/runtime/session-meta.ts`)
 * rather than importing `gateway/session-utils.ts`, so search runtime boundaries
 * stay decoupled from the gateway module graph.
 */

import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore, updateSessionStoreEntry } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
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

function resolveSessionStorePath(sessionKey: string, agentId?: string, explicitStorePath?: string): string {
  if (explicitStorePath) {
    return explicitStorePath;
  }
  const parsed = parseAgentSessionKey(sessionKey);
  return resolveStorePath(loadConfig().session?.store, {
    agentId: parsed?.agentId ?? agentId,
  });
}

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
    const storePath = resolveSessionStorePath(ctx.sessionKey, ctx.agentId, options.storePath);
    if (options.storePath) {
      await SessionStore.update(storePath, ctx.sessionKey, async (existing) => {
        const next = mergeSearchedRepos(existing.searchedRepos, repos);
        return next ? { searchedRepos: next } : null;
      });
      return;
    }
    await updateSessionStoreEntry({
      storePath,
      sessionKey: ctx.sessionKey,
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
    const storePath = resolveSessionStorePath(sessionKey, undefined, options.storePath);
    const entry = SessionStore.get(storePath, sessionKey);
    return Array.isArray(entry?.searchedRepos) ? [...entry.searchedRepos] : [];
  } catch (error) {
    log.warn("searched-repos record unreadable; reporting none", {
      sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
