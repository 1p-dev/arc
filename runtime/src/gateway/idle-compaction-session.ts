import { resolveSessionAgentIds } from "../agents/agent-scope.js";
import type { IdleCompactionTurn } from "../agents/compaction-idle-turns.js";
import {
  loadStoredSessionLastTurn,
  readStoredSessionLastTurn,
} from "../agents/pi-embedded-runner/run/session-last-turn-store.js";
import type { SessionLastTurn } from "../agents/pi-embedded-runner/run/session-last-turn.js";
import { sessionTurnPlace } from "../agents/pi-embedded-runner/run/session-turn-place.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import {
  getSessionEntry,
  listSessionEntriesPage,
  mutateSessionStoreEntry,
  resolveAllAgentSessionStoreTargets,
  resolveStorePath,
} from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveSessionAccount } from "../sessions/session-account.js";
import type { IdleCompactionFailure, IdleSessionSnapshot } from "./idle-compaction.js";
import { readSessionCompactionSettings } from "./session-compaction-read.js";

// A session's row as the idle timer reads and writes it (gateway/idle-compaction.ts):
// what idle comes to on it, the count a compaction adds, and the rows a
// restart arms again.

/** Rows read per page of the scan after a restart, newest first. */
const REARM_PAGE_ROWS = 200;
/** At most this many rows of one agent's store are read: a store busier than that within the window is cut short. */
export const IDLE_REARM_MAX_ROWS_PER_STORE = 5_000;

function storeOf(cfg: PlayerOneConfig, target: IdleCompactionTurn): { agentId: string; storePath: string } {
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: target.sessionKey,
    config: cfg,
    agentId: target.agentId,
  });
  return { agentId: sessionAgentId, storePath: resolveStorePath(cfg.session?.store, { agentId: sessionAgentId }) };
}

/**
 * What idle comes to on a row: the one read of its compaction settings, which
 * the chat settings modal shows, and its stored last request. Undefined for a
 * row with no transcript. The transcript is the live row's, as a run that
 * only compacts takes it (run/session-turn-place.ts), never the record's.
 */
export function idleSessionSnapshot(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry: SessionEntry | undefined;
  agentId: string;
  /** The row's transcript, from its place. */
  transcriptPath: string;
}): IdleSessionSnapshot | undefined {
  const { entry } = params;
  if (!entry?.sessionId) {
    return undefined;
  }
  const { idle } = readSessionCompactionSettings(params);
  const stored = readStoredSessionLastTurn(entry);
  const account = stored.ok ? resolveSessionAccount(entry, stored.request.provider)?.profileId : undefined;
  const failedCheck =
    stored.ok && entry.idleCompactionFailure?.lastRequestStartedAt === stored.request.startedAt
      ? entry.idleCompactionFailure
      : undefined;
  return {
    sessionId: entry.sessionId,
    facts: {
      applies: idle.applies,
      ...(idle.reason ? { reason: idle.reason } : {}),
      cacheLifetime: idle.cacheLifetime,
      ...(idle.thresholdTokens !== undefined
        ? { thresholdTokens: /* secret-scan-ok -- token count */ idle.thresholdTokens }
        : {}),
      ...(stored.ok
        ? {
            lastRequest: {
              startedAt: stored.request.startedAt,
              promptTokens: /* secret-scan-ok -- token count */ stored.request.promptTokens,
            },
          }
        : {}),
    },
    transcriptPath: params.transcriptPath,
    ...(stored.ok ? { lastRequest: stored.request } : {}),
    ...(account ? { account } : {}),
    ...(failedCheck ? { failedCheck } : {}),
  };
}

/** The row read fresh, with the live configuration. */
export function readIdleSession(target: IdleCompactionTurn): IdleSessionSnapshot | undefined {
  const cfg = loadConfig();
  const { agentId, storePath } = storeOf(cfg, target);
  const entry = getSessionEntry(storePath, target.sessionKey);
  if (!entry?.sessionId) {
    return undefined;
  }
  const place = sessionTurnPlace({
    config: cfg,
    sessionKeys: [target.sessionKey],
    agentId,
    storePath,
    entry: { ...entry, sessionId: entry.sessionId },
  });
  return idleSessionSnapshot({
    cfg,
    sessionKey: target.sessionKey,
    entry,
    agentId,
    transcriptPath: place.sessionFile,
  });
}

/**
 * The turn idle repeats: the one stored with the request it was armed for,
 * in the live row's place (run/session-last-turn-store.ts). Not this
 * process's own record, which a turn that then failed may have replaced.
 */
export function loadIdleSessionTurn(sessionKey: string): SessionLastTurn | undefined {
  return loadStoredSessionLastTurn({ config: loadConfig(), sessionKeys: [sessionKey] });
}

/**
 * Counts an idle compaction on the row, as every compaction is counted. The
 * compaction itself stamps the row's `updatedAt`, as any compaction does
 * (pi-embedded-runner/compact.ts, syncPostCompactionSessionUsage); this write
 * leaves it as that left it.
 */
export async function countIdleCompaction(params: { sessionKey: string; sessionId: string }): Promise<void> {
  await mutateSessionStoreEntry({
    storePath: storeOf(loadConfig(), params).storePath,
    sessionKey: params.sessionKey,
    mutate: (existing) =>
      existing && existing.sessionId === params.sessionId
        ? { ...existing, compactionCount: (existing.compactionCount ?? 0) + 1 }
        : undefined,
  });
}

/**
 * Records a failed idle compaction check on that session's row (O(1), single-key
 * write), so restarts and re-arms do not retry the same request until a new turn
 * replaces `lastTurn`. Leaves `updatedAt` untouched.
 */
export async function recordIdleCompactionFailure(failure: IdleCompactionFailure): Promise<void> {
  await mutateSessionStoreEntry({
    storePath: storeOf(loadConfig(), { sessionKey: failure.sessionKey }).storePath,
    sessionKey: failure.sessionKey,
    mutate: (existing) => {
      if (!existing || existing.lastTurn?.request.startedAt !== failure.lastRequestStartedAt) {
        return undefined;
      }
      return {
        ...existing,
        idleCompactionFailure: {
          at: failure.at,
          lastRequestStartedAt: failure.lastRequestStartedAt,
          step: failure.step,
          reason: failure.reason,
          ...(failure.error ? { error: failure.error } : {}),
          ...(failure.route ? { route: failure.route } : {}),
          ...(failure.episodeId ? { episodeId: failure.episodeId } : {}),
        },
      };
    },
  });
}

/** The sessions with a stored last turn whose rows changed at or after `since`, every agent's store, newest first. */
export async function listRecentIdleSessions(since: number): Promise<IdleCompactionTurn[]> {
  const targets = await resolveAllAgentSessionStoreTargets(loadConfig());
  const found: IdleCompactionTurn[] = [];
  for (const target of targets) {
    for (let offset = 0; offset < IDLE_REARM_MAX_ROWS_PER_STORE; ) {
      const page = listSessionEntriesPage(target.storePath, { limit: REARM_PAGE_ROWS, offset });
      let older = false;
      for (const { sessionKey, entry } of page.rows) {
        // A turn's end stamps the row after its last request started, so an older row holds no warm request.
        if ((entry.updatedAt ?? 0) < since) {
          older = true;
          break;
        }
        if (entry.lastTurn) {
          found.push({ sessionKey, agentId: target.agentId });
        }
      }
      if (older || page.scanned < REARM_PAGE_ROWS) {
        break;
      }
      offset += page.scanned;
    }
  }
  return found;
}
