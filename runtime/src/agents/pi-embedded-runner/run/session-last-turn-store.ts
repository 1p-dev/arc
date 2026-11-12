import type { PlayerOneConfig } from "../../../config/config.js";
import {
  getSessionEntry,
  mutateSessionStoreEntry,
  resolveStorePath,
  type SessionEntry,
  type SessionLastRequest,
  type StoredSessionLastTurn,
} from "../../../config/sessions.js";
import { resolveSessionAgentIds } from "../../agent-scope.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "../../usage.js";
import { log } from "../logger.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import { isSessionTurnRun, toSessionLastTurn, type SessionLastTurn } from "./session-last-turn.js";

// A session's last measured turn on its stored row
// (private-repo/1p/plans/session-compaction-strategies/, task 4.1): the
// run's shape that a run that only compacts repeats, and its last request,
// which idle is timed from. In memory the shape is lost at a restart
// (run/session-last-turn.ts); the row keeps it.
//
// Both are written together, at the end of a run whose last reply the
// provider measured, so the shape is the one that made the request the
// provider holds in its cache. A run that failed before any reply leaves the
// row's record as it was. What is stored is the in-memory record's plain data:
// no configuration, no key and no token, and the skills snapshot only when it
// is not the row's own.

/** What a run's last reply says about its request. Only the fields read here. */
export type MeasuredReply = {
  timestamp?: unknown;
  provider?: unknown;
  model?: unknown;
  api?: unknown;
  usage?: unknown;
};

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

/** Pure. The request a reply measured, or undefined when the reply carries no provider count or start. */
export function toSessionLastRequest(
  reply: MeasuredReply | undefined,
  authProfileId: string | undefined,
): SessionLastRequest | undefined {
  const promptTokens = derivePromptTokens(normalizeUsage(reply?.usage as UsageLike | undefined)); // secret-scan-ok -- token count
  const provider = nonEmpty(reply?.provider);
  const model = nonEmpty(reply?.model);
  const startedAt = reply?.timestamp;
  if (!promptTokens || promptTokens <= 0 || !provider || !model) {
    return undefined;
  }
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt <= 0) {
    return undefined;
  }
  const api = nonEmpty(reply?.api);
  const account = nonEmpty(authProfileId);
  return {
    startedAt,
    provider,
    model,
    ...(api ? { api } : {}),
    ...(account ? { authProfileId: account } : {}),
    promptTokens,
  };
}

/** Pure. The record a row stores: the turn, without the skills snapshot when it is the row's own. */
export function toStoredSessionLastTurn(params: {
  turn: SessionLastTurn;
  request: SessionLastRequest;
  rowSkillsSnapshot: SessionEntry["skillsSnapshot"];
}): StoredSessionLastTurn {
  const { skillsSnapshot, ...rest } = params.turn;
  const fromRow =
    skillsSnapshot !== undefined &&
    params.rowSkillsSnapshot !== undefined &&
    JSON.stringify(skillsSnapshot) === JSON.stringify(params.rowSkillsSnapshot);
  // A JSON round trip, so the row holds plain data and nothing of the caller's.
  const turn = JSON.parse(JSON.stringify(fromRow ? rest : params.turn)) as Record<string, unknown>;
  return {
    sessionId: params.turn.sessionId,
    turn,
    ...(fromRow ? { skillsSnapshotFromRow: true as const } : {}),
    request: params.request,
  };
}

export type StoredLastTurnRead =
  | { ok: true; turn: SessionLastTurn; request: SessionLastRequest }
  | { ok: false; reason: "none" | "other_transcript" | "malformed" };

/**
 * Pure. The last turn a row's record gives back, with the row's own skills
 * snapshot where it was left out. A record for another transcript than the
 * row's current one is refused: a reset or a new session starts a new one.
 */
export function readStoredSessionLastTurn(entry: SessionEntry | undefined): StoredLastTurnRead {
  if (!entry?.lastTurn) {
    return { ok: false, reason: "none" };
  }
  const stored = entry.lastTurn;
  if (stored.sessionId !== entry.sessionId) {
    return { ok: false, reason: "other_transcript" };
  }
  const turn = stored.turn;
  if (
    !turn ||
    typeof turn !== "object" ||
    turn.sessionId !== stored.sessionId ||
    typeof turn.sessionFile !== "string" ||
    typeof turn.workspaceDir !== "string" ||
    !stored.request
  ) {
    return { ok: false, reason: "malformed" };
  }
  return {
    ok: true,
    turn: {
      ...(turn as SessionLastTurn),
      ...(stored.skillsSnapshotFromRow && entry.skillsSnapshot ? { skillsSnapshot: entry.skillsSnapshot } : {}),
    },
    request: stored.request,
  };
}

function storePathFor(config: PlayerOneConfig | undefined, sessionKey: string, agentId?: string): string {
  const { sessionAgentId } = resolveSessionAgentIds({ sessionKey, config, agentId });
  return resolveStorePath(config?.session?.store, { agentId: sessionAgentId });
}

export type PersistSessionLastTurnDeps = { mutateSessionStoreEntry: typeof mutateSessionStoreEntry };

/**
 * Writes a run's last turn and its last measured request on the session's row,
 * at the run's end. Nothing for a run that is not a turn of its session, for a
 * reply with no provider count, or for a row now on another transcript. Never
 * throws: the turn is done, and a missing record costs only a cache read later.
 */
export async function persistSessionLastTurn(
  params: {
    run: RunEmbeddedPiAgentParams;
    /** The transcript the run used: a run moved to another one mid-way records nothing. */
    sessionIdUsed: string;
    reply: MeasuredReply | undefined;
    /** The account the last request went out on. */
    authProfileId?: string;
  },
  deps?: PersistSessionLastTurnDeps,
): Promise<void> {
  try {
    const sessionKey = params.run.sessionKey?.trim();
    if (!sessionKey || !isSessionTurnRun(params.run) || params.sessionIdUsed !== params.run.sessionId) {
      return;
    }
    const request = toSessionLastRequest(params.reply, params.authProfileId);
    if (!request) {
      return;
    }
    const turn = toSessionLastTurn(params.run);
    await (deps?.mutateSessionStoreEntry ?? mutateSessionStoreEntry)({
      storePath: storePathFor(params.run.config, sessionKey, params.run.agentId),
      sessionKey,
      mutate: (existing) => {
        // Reset or deleted while the run drained: never write onto another transcript's row.
        if (!existing || existing.sessionId !== turn.sessionId) {
          return undefined;
        }
        return {
          ...existing,
          lastTurn: toStoredSessionLastTurn({ turn, request, rowSkillsSnapshot: existing.skillsSnapshot }),
        };
      },
    });
  } catch (error) {
    log.warn(`evt=session_last_turn_not_stored error=${error instanceof Error ? error.name : typeof error}`);
  }
}

/**
 * The last turn stored on the row of any of a session's keys, for a run that
 * only compacts after a restart. Undefined when none is stored or it is
 * refused (logged once here, as the caller's fallback then decides).
 */
export function loadStoredSessionLastTurn(params: {
  config?: PlayerOneConfig;
  sessionKeys: readonly string[];
}): SessionLastTurn | undefined {
  for (const sessionKey of params.sessionKeys) {
    const entry = getSessionEntry(storePathFor(params.config, sessionKey), sessionKey);
    if (!entry) {
      continue;
    }
    const read = readStoredSessionLastTurn(entry);
    if (read.ok) {
      return read.turn;
    }
    if (read.reason !== "none") {
      log.info(`evt=session_last_turn_refused reason=${read.reason} session=${sessionKey}`);
    }
    return undefined;
  }
  return undefined;
}
