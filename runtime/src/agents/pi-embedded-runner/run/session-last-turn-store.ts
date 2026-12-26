import type { PlayerOneConfig } from "../../../config/config.js";
import {
  getSessionEntry,
  mutateSessionStoreEntry,
  resolveStorePath,
  type SessionAccountMoveCause,
  type SessionEntry,
  type SessionLastRequest,
  type StoredSessionLastTurn,
} from "../../../config/sessions.js";
import { chainAccountMove } from "../../../config/sessions/account-move.js";
import { noteFastModeAccount } from "../../../config/sessions/fast-mode-account.js";
import { ownScheduledJobsOfRun } from "../../../sessions/input-provenance.js";
import { isMessageOrigin } from "../../../sessions/message-origin.js";
import { resolveSessionAgentIds } from "../../agent-scope.js";
import { parsePinnedModelOverride } from "../../auth-profiles/payer-affinity.js";
import type { AccountMoveFacts } from "../../auth-profiles/plan-reset.js";
import { isOperatorsOwnLastTurn } from "../../compaction-idle-owner.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "../../usage.js";
import { log } from "../logger.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import { pickStoredLastTurnFields, type StoredLastTurnFields } from "./session-last-turn-fields.js";
import { isRepeatableSessionTurn, toSessionLastTurn, type SessionLastTurn } from "./session-last-turn.js";
import { sessionTurnPlace } from "./session-turn-place.js";

// A session's last measured turn on its stored row
// (private-repo/1p/plans/session-compaction-strategies/, task 4.1): the
// run's shape that a run that only compacts repeats, and its last request,
// which idle is timed from. In memory the shape is lost at a restart
// (run/session-last-turn.ts); the row keeps it.
//
// Both are written together, at the end of a run whose last reply the
// provider measured, so the shape is the one that made the request the
// provider holds in its cache. A run that failed before any reply leaves the
// row's record as it was. What is stored is an allow list of the in-memory
// record's plain data (run/session-last-turn-fields.ts): no configuration, no
// key, no token, no path and no session key, and the skills snapshot only when
// it is not the row's own. A record read back gets its place (transcript,
// workspace, agent directory) from the live row and the configuration.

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

/**
 * Pure. The record a row stores: the turn's allow-listed fields
 * (run/session-last-turn-fields.ts), without its place and without the skills
 * snapshot when it is the row's own.
 */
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
  const fields = pickStoredLastTurnFields(fromRow ? rest : params.turn);
  const turn = JSON.parse(JSON.stringify(fields)) as Record<string, unknown>;
  return {
    sessionId: params.turn.sessionId,
    turn,
    ...(fromRow ? { skillsSnapshotFromRow: true as const } : {}),
    request: params.request,
  };
}

export type StoredLastTurnRead =
  | { ok: true; fields: StoredLastTurnFields; request: SessionLastRequest }
  | { ok: false; reason: "none" | "other_transcript" | "malformed" };

/**
 * Pure. What a row's record gives back of its turn: the allow-listed fields
 * and nothing else it holds, with the row's own skills snapshot where it was
 * left out. Not a turn to run: the place comes from the live row
 * (`loadStoredSessionLastTurn`). A record for another transcript than the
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
  if (!turn || typeof turn !== "object" || Array.isArray(turn) || !stored.request) {
    return { ok: false, reason: "malformed" };
  }
  return {
    ok: true,
    fields: {
      ...(pickStoredLastTurnFields(turn) as StoredLastTurnFields),
      ...(stored.skillsSnapshotFromRow && entry.skillsSnapshot ? { skillsSnapshot: entry.skillsSnapshot } : {}),
    },
    request: stored.request,
  };
}

function storePathFor(config: PlayerOneConfig | undefined, sessionKey: string, agentId?: string): string {
  const { sessionAgentId } = resolveSessionAgentIds({ sessionKey, config, agentId });
  return resolveStorePath(config?.session?.store, { agentId: sessionAgentId });
}

/**
 * Pure. The row's account after a turn that moved off it: the account that served, as the placer's own
 * choice. Nothing when the row's account is not marked as the placer's own (`auto`): one the user named (a pin yields
 * at a limit and recovers when it clears), or an older row with no source, left as it was; or when the row's account is no longer the one the run started on (changed during the turn).
 */
function movedAccountFields(
  existing: SessionEntry,
  movedFrom: string | undefined,
  servedOn: string | undefined,
  move: { at: number; cause: SessionAccountMoveCause; fromRoute?: boolean; facts?: AccountMoveFacts },
):
  | Pick<SessionEntry, "authProfileOverride" | "authProfileOverrideSource" | "authProfileMove" | "fastModeFor">
  | undefined {
  if (!movedFrom || !servedOn || movedFrom === servedOn) {
    return undefined;
  }
  // A chat on the account its default or a rule names has none on its row (`fromRoute`): it gets the one it moved to,
  // unless a model was picked for it meanwhile.
  const onRoute = move.fromRoute === true && !existing.authProfileOverride?.trim() && !existing.modelOverride?.trim();
  const placed = existing.authProfileOverride === movedFrom && existing.authProfileOverrideSource === "auto";
  // One written in the chat's model isn't on its row either.
  const inModel =
    !existing.authProfileOverride?.trim() &&
    parsePinnedModelOverride(existing.modelOverride ?? "").profileId === movedFrom;
  if (!placed && !onRoute && !inModel) {
    return undefined;
  }
  const left = { ...existing };
  noteFastModeAccount(left, movedFrom, move.at);
  return {
    ...(left.fastModeFor ? { fastModeFor: left.fastModeFor } : {}),
    authProfileOverride: servedOn,
    authProfileOverrideSource: "auto",
    authProfileMove: chainAccountMove(
      existing.authProfileMove,
      { from: movedFrom, to: servedOn, at: move.at, cause: move.cause },
      move.facts,
    ),
  };
}

/** The chat's row now, for a run that waited while the operator may have changed its account, pool or model. */
export function readSessionAccountChoice(run: {
  config?: PlayerOneConfig;
  sessionKey?: string;
  agentId?: string;
}): SessionEntry | undefined {
  const sessionKey = run.sessionKey?.trim();
  return sessionKey ? getSessionEntry(storePathFor(run.config, sessionKey, run.agentId), sessionKey) : undefined;
}

/**
 * Writes a move a compaction made on the session's row (part 6: an overflow compaction that could not run on the
 * turn's own account and was placed on another). The same rule as a turn's move: only off the row's own placed
 * account (`auto`), never off an account the user named. Never throws.
 */
export async function persistSessionAccountMove(
  params: {
    config: PlayerOneConfig | undefined;
    sessionKey: string | undefined;
    agentId?: string;
    from: string;
    to: string;
    cause: SessionAccountMoveCause;
    /** `from` is the account the turn's default or rule names, not one on the chat's row. */
    fromRoute?: boolean;
    /** What the move means for a later way back to a plan (`accountMoveFacts`). */
    facts?: AccountMoveFacts;
    now?: number;
  },
  deps?: PersistSessionLastTurnDeps,
): Promise<void> {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return;
  }
  try {
    await (deps?.mutateSessionStoreEntry ?? mutateSessionStoreEntry)({
      storePath: storePathFor(params.config, sessionKey, params.agentId),
      sessionKey,
      mutate: (existing) => {
        const fields = existing
          ? movedAccountFields(existing, params.from, params.to, {
              at: params.now ?? Date.now(),
              cause: params.cause,
              ...(params.fromRoute ? { fromRoute: true } : {}),
              ...(params.facts ? { facts: params.facts } : {}),
            })
          : undefined;
        return existing && fields ? { ...existing, ...fields } : undefined;
      },
    });
  } catch (error) {
    log.warn(`evt=session_account_move_not_stored error=${error instanceof Error ? error.name : typeof error}`);
  }
}

export type PersistSessionLastTurnDeps = { mutateSessionStoreEntry: typeof mutateSessionStoreEntry };

/**
 * Records a turn's origin and scheduled jobs on its session's row as it starts (`lastTurnStart`), before the run,
 * whether or not it ends with a measured reply: a turn that errors, is stopped or is cut off by a restart still
 * replaces the one before it, with no origin when it had none. A system entry after a restart continues what this
 * records (`sessions/session-origin.ts`), never `lastTurn`, which may be an earlier turn's. A failed write is logged;
 * the row then still shows an earlier start with an earlier turn-start id, which no longer matches the id this run
 * stamps on its messages in the transcript, so the read gives no origin (`sessions/turn-start-transcript.ts`).
 */
export async function persistSessionTurnStart(
  run: RunEmbeddedPiAgentParams,
  deps?: PersistSessionLastTurnDeps,
): Promise<void> {
  try {
    const sessionKey = run.sessionKey?.trim();
    const sessionId = run.sessionId;
    if (!sessionKey || !sessionId || !isRepeatableSessionTurn(run)) {
      return;
    }
    const origin = run.inputProvenance?.origin ?? run.messageOrigin;
    // Its own jobs only, never those a message it took carried: an entry that continues it carries these (A-1125-28).
    const jobs = ownScheduledJobsOfRun(run);
    const turnStartId = run.turnStartId?.trim();
    const lastTurnStart = {
      sessionId,
      ...(turnStartId ? { turnStartId } : {}),
      ...(isMessageOrigin(origin) ? { origin } : {}),
      ...jobs,
    };
    await (deps?.mutateSessionStoreEntry ?? mutateSessionStoreEntry)({
      storePath: storePathFor(run.config, sessionKey, run.agentId),
      sessionKey,
      mutate: (existing) => (existing && existing.sessionId === sessionId ? { ...existing, lastTurnStart } : undefined),
    });
  } catch (error) {
    log.warn(`evt=session-turn-start-not-recorded error=${error instanceof Error ? error.name : "unknown"}`);
  }
}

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
    /**
     * The session's placed account the run started on, when the run left it, for whatever reason, and served on
     * `authProfileId`, another account of the same provider. That account becomes the session's, so the next turn
     * starts there and does not move back when the old one clears.
     */
    accountMovedFrom?: string;
    accountMoveCause?: SessionAccountMoveCause;
    /** `accountMovedFrom` is the account the turn's default or rule names (`persistSessionAccountMove`). */
    accountMovedFromRoute?: boolean;
    accountMoveFacts?: AccountMoveFacts;
  },
  deps?: PersistSessionLastTurnDeps,
): Promise<void> {
  try {
    const sessionKey = params.run.sessionKey?.trim();
    if (!sessionKey || !isRepeatableSessionTurn(params.run) || params.sessionIdUsed !== params.run.sessionId) {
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
        const lastTurn = toStoredSessionLastTurn({ turn, request, rowSkillsSnapshot: existing.skillsSnapshot });
        // The operator's own turn marks the chat as theirs, for idle's default once an agent's message or a
        // scheduled run is the last turn (compaction-settings.ts, A-1127-03).
        const operatorsOwn = isOperatorsOwnLastTurn({
          sessionId: existing.sessionId,
          chatType: existing.chatType,
          lastTurn,
        });
        const { idleCompactionFailure: _clearedFailure, ...withoutFailure } = existing;
        return {
          ...withoutFailure,
          lastTurn,
          ...(operatorsOwn ? { operatorTurnAt: Date.now() } : {}),
          ...movedAccountFields(existing, params.accountMovedFrom, params.authProfileId, {
            at: Date.now(),
            cause: params.accountMoveCause ?? "limit",
            ...(params.accountMovedFromRoute ? { fromRoute: true } : {}),
            ...(params.accountMoveFacts ? { facts: params.accountMoveFacts } : {}),
          }),
        };
      },
    });
  } catch (error) {
    log.warn(`evt=session_last_turn_not_stored error=${error instanceof Error ? error.name : typeof error}`);
  }
}

/**
 * The last turn stored on the row of any of a session's keys, for a run that
 * only compacts after a restart: the record's fields, in the place the live
 * row and the configuration give (run/session-turn-place.ts). Undefined when
 * none is stored or it is refused (logged once here, as the caller's fallback
 * then decides).
 */
export function loadStoredSessionLastTurn(params: {
  config: PlayerOneConfig;
  sessionKeys: readonly string[];
}): SessionLastTurn | undefined {
  for (const sessionKey of params.sessionKeys) {
    const storePath = storePathFor(params.config, sessionKey);
    const entry = getSessionEntry(storePath, sessionKey);
    if (!entry?.sessionId) {
      continue;
    }
    const read = readStoredSessionLastTurn(entry);
    if (!read.ok) {
      if (read.reason !== "none") {
        log.info(`evt=session_last_turn_refused reason=${read.reason} session=${sessionKey}`);
      }
      return undefined;
    }
    const place = sessionTurnPlace({
      config: params.config,
      sessionKeys: [sessionKey, ...params.sessionKeys.filter((key) => key !== sessionKey)],
      agentId: resolveSessionAgentIds({ sessionKey, config: params.config }).sessionAgentId,
      storePath,
      entry: { ...entry, sessionId: entry.sessionId },
    });
    return {
      ...read.fields,
      sessionId: place.sessionId,
      sessionKey,
      agentId: place.agentId,
      sessionFile: place.sessionFile,
      workspaceDir: place.workspaceDir,
      agentDir: place.agentDir,
    };
  }
  return undefined;
}
