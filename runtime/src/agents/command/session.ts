import crypto from "node:crypto";
import type { MsgContext } from "../../auto-reply/templating.js";
import {
  normalizeThinkLevel,
  normalizeVerboseLevel,
  type ThinkLevel,
  type VerboseLevel,
} from "../../auto-reply/thinking.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  evaluateSessionFreshness,
  getSessionEntry,
  findSessionEntriesBySessionId,
  resolveAgentIdFromSessionKey,
  resolveChannelResetConfig,
  resolveExplicitAgentSessionKey,
  resolveSessionResetPolicy,
  resolveSessionResetType,
  resetSessionConversationAccounting,
  resolveSessionKey,
  resolveStorePath,
  type SessionEntry,
} from "../../config/sessions.js";
import { normalizeMainKey } from "../../routing/session-key.js";
import { listAgentIds } from "../agent-scope.js";
import { clearBootstrapSnapshotOnSessionRollover } from "../bootstrap-cache.js";

export type SessionResolution = {
  sessionId: string;
  sessionKey?: string;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  storePath: string;
  isNewSession: boolean;
  persistedThinking?: ThinkLevel;
  persistedVerbose?: VerboseLevel;
  expectedSessionId: string | null;
};

type SessionKeyResolution = {
  sessionKey?: string;
  sessionStore: Record<string, SessionEntry>;
  storePath: string;
};

export function resolveSessionKeyForRequest(opts: {
  cfg: PlayerOneConfig;
  to?: string;
  sessionId?: string;
  sessionKey?: string;
  agentId?: string;
}): SessionKeyResolution {
  const sessionCfg = opts.cfg.session;
  const scope = sessionCfg?.scope ?? "per-sender";
  const mainKey = normalizeMainKey(sessionCfg?.mainKey);
  const explicitSessionKey =
    opts.sessionKey?.trim() ||
    resolveExplicitAgentSessionKey({
      cfg: opts.cfg,
      agentId: opts.agentId,
    });
  const storeAgentId = resolveAgentIdFromSessionKey(explicitSessionKey);
  const storePath = resolveStorePath(sessionCfg?.store, {
    agentId: storeAgentId,
  });

  const ctx: MsgContext | undefined = opts.to?.trim() ? { From: opts.to } : undefined;
  let sessionKey: string | undefined = explicitSessionKey ?? (ctx ? resolveSessionKey(scope, ctx, mainKey) : undefined);

  // Fast path: when a concrete key is known (explicit from the caller, or derived
  // from --to), point-query just that entry instead of reading + JSON-parsing the
  // ENTIRE agent store. The whole-store read below is only needed for the sessionId
  // reverse-lookup, which has no key to point at. On a heavily-used tenant that
  // whole-store read was ~280ms PER TURN (22k sessions, on the critical pre-run
  // path); the point query is O(1). The returned store is intentionally minimal --
  // every consumer of this result reads `store[sessionKey]` only (audited), never
  // iterating the map.
  const entryForKey = sessionKey ? getSessionEntry(storePath, sessionKey) : undefined;
  const needsSessionIdReverseLookup =
    !explicitSessionKey && !!opts.sessionId && (!sessionKey || entryForKey?.sessionId !== opts.sessionId);

  if (!needsSessionIdReverseLookup) {
    const sessionStore: Record<string, SessionEntry> = sessionKey && entryForKey ? { [sessionKey]: entryForKey } : {};
    return { sessionKey, sessionStore, storePath };
  }

  // Reverse-lookup path: a sessionId was provided but no matching key, so we
  // search by sessionId. The comment that used to sit here said an index was
  // "left to the session-store migration" -- #727 added it
  // (`idx_sessions_session_id_json`), so this is a lookup now rather than a read
  // and JSON.parse of every row of every agent's store (#735). Like the fast
  // path above, it returns a one-entry map: the caller only ever indexes it by
  // the key it was handed back.
  const wantedSessionId = opts.sessionId ?? "";
  const primaryMatch = wantedSessionId
    ? findSessionEntriesBySessionId([{ agentId: storeAgentId, storePath }], wantedSessionId)[0]
    : undefined;
  const keyedEntry = sessionKey ? getSessionEntry(storePath, sessionKey) : undefined;
  const sessionStore: Record<string, SessionEntry> = sessionKey && keyedEntry ? { [sessionKey]: keyedEntry } : {};

  // Prefer to re-use the entry whose id matches, even when no key was derived.
  if (!sessionKey || keyedEntry?.sessionId !== opts.sessionId) {
    if (primaryMatch) {
      sessionKey = primaryMatch.sessionKey;
      sessionStore[primaryMatch.sessionKey] = primaryMatch.entry;
    }
  }

  // When sessionId was provided but not found in the primary store, search all agent stores.
  // Sessions created under a specific agent live in that agent's store file; the primary
  // store (derived from the default agent) won't contain them.
  // Also covers the case where --to derived a sessionKey that doesn't match the requested sessionId.
  if (!sessionKey || sessionStore[sessionKey]?.sessionId !== opts.sessionId) {
    const allAgentIds = listAgentIds(opts.cfg);
    for (const agentId of allAgentIds) {
      if (agentId === storeAgentId) {
        continue;
      }
      const altStorePath = resolveStorePath(sessionCfg?.store, { agentId });
      const altMatch = wantedSessionId
        ? findSessionEntriesBySessionId([{ agentId, storePath: altStorePath }], wantedSessionId)[0]
        : undefined;
      if (altMatch) {
        return {
          sessionKey: altMatch.sessionKey,
          sessionStore: { [altMatch.sessionKey]: altMatch.entry },
          storePath: altStorePath,
        };
      }
    }
  }

  return { sessionKey, sessionStore, storePath };
}

export function resolveSession(opts: {
  cfg: PlayerOneConfig;
  to?: string;
  sessionId?: string;
  sessionKey?: string;
  agentId?: string;
}): SessionResolution {
  const sessionCfg = opts.cfg.session;
  const { sessionKey, sessionStore, storePath } = resolveSessionKeyForRequest({
    cfg: opts.cfg,
    to: opts.to,
    sessionId: opts.sessionId,
    sessionKey: opts.sessionKey,
    agentId: opts.agentId,
  });
  const now = Date.now();

  const sessionEntry = sessionKey ? sessionStore[sessionKey] : undefined;
  const expectedSessionId = sessionEntry?.sessionId ?? null;

  const resetType = resolveSessionResetType({ sessionKey });
  const channelReset = resolveChannelResetConfig({
    sessionCfg,
    channel: sessionEntry?.lastChannel ?? sessionEntry?.channel,
  });
  const resetPolicy = resolveSessionResetPolicy({
    sessionCfg,
    resetType,
    resetOverride: channelReset,
  });
  const fresh = sessionEntry
    ? evaluateSessionFreshness({
        updatedAt: sessionEntry.updatedAt,
        now,
        policy: resetPolicy,
      }).fresh
    : false;
  const sessionId = opts.sessionId?.trim() || (fresh ? sessionEntry?.sessionId : undefined) || crypto.randomUUID();
  const isNewSession = !fresh && !opts.sessionId;
  const resolvedSessionEntry = isNewSession
    ? resetSessionConversationAccounting({
        ...sessionEntry,
        sessionId,
        sessionFile: undefined,
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
        updatedAt: now,
        systemSent: false,
      })
    : sessionEntry;

  if (isNewSession && sessionKey && resolvedSessionEntry) {
    sessionStore[sessionKey] = resolvedSessionEntry;
  }

  clearBootstrapSnapshotOnSessionRollover({
    sessionKey,
    previousSessionId: isNewSession ? sessionEntry?.sessionId : undefined,
  });

  const persistedThinking =
    fresh && sessionEntry?.thinkingLevel ? normalizeThinkLevel(sessionEntry.thinkingLevel) : undefined;
  const persistedVerbose =
    fresh && sessionEntry?.verboseLevel ? normalizeVerboseLevel(sessionEntry.verboseLevel) : undefined;

  return {
    sessionId,
    sessionKey,
    sessionEntry: resolvedSessionEntry,
    sessionStore,
    storePath,
    isNewSession,
    persistedThinking,
    persistedVerbose,
    expectedSessionId,
  };
}
