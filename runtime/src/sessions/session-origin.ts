import { loadConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { resolveSessionEntryByKey } from "../config/sessions/store.js";
import { isMessageOrigin, type MessageOrigin } from "./message-origin.js";
import { isAcpSessionKey, isCronSessionKey, isSubagentSessionKey, parseAgentSessionKey } from "./session-key-utils.js";
import {
  mergeScheduledJobsCarriers,
  normalizeScheduledJobsCarrier,
  type ScheduledJobsStamp,
  storedTurnScheduledJobs,
} from "./turn-scheduled-jobs.js";

/**
 * The origin a session was started with, and the origin of the job it works
 * for (`sessions/message-origin.ts`).
 *
 * A helper chat, a teammate's session or a coding-harness session carries the
 * origin of the turn that started it on its row (`messageOrigin`, written with its
 * parentage and immutable after); a job carries the origin of the turn that
 * created it, and its coordinator and workers are judged by it whoever runs
 * the job later. When either is outside, every turn of the session is.
 *
 * Rows an older build wrote: a device denial it stamped reads as the outside
 * origin it stood for, and a helper with neither stamp reads as the
 * operator's, as such a helper was treated then. A store that throws is left
 * to throw, so the caller can refuse rather than guess.
 */

/** The outside origin an older build's device denial stood for. */
export function originFromLegacyDeviceDenial(denial: string): MessageOrigin {
  return denial === "hosted-chat" ? "remote" : "contact";
}

/** Pure. The origin a row records, with an older build's stamp read as above. */
export function originOfSessionRow(
  sessionKey: string,
  entry: { messageOrigin?: unknown; operatorDeviceDenial?: unknown } | undefined,
): MessageOrigin | undefined {
  if (isMessageOrigin(entry?.messageOrigin)) {
    return entry.messageOrigin;
  }
  const legacy = typeof entry?.operatorDeviceDenial === "string" ? entry.operatorDeviceDenial.trim() : "";
  if (legacy) {
    return originFromLegacyDeviceDenial(legacy);
  }
  return entry && (isSubagentSessionKey(sessionKey) || isAcpSessionKey(sessionKey)) ? "operator" : undefined;
}

/**
 * The origin a runtime notice to a session carries (a reminder, a resume, a
 * stop, a recovery): the session's own, since the notice continues the work
 * the session was started with. A session with none, and a store that will
 * not read, leave the notice unstamped, which is outside.
 */
export function noticeOriginForSession(sessionKey: string | undefined): MessageOrigin | undefined {
  const key = sessionKey?.trim();
  if (!key) {
    return undefined;
  }
  try {
    // A scheduled job's own session: its runs, and what it reports, are cron's.
    return readSessionOrigin(key) ?? (isCronSessionKey(key) ? "cron" : undefined);
  } catch {
    return undefined;
  }
}

function readSessionRow(sessionKey: string): Record<string, unknown> | undefined {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId) {
    return undefined;
  }
  const cfg = loadConfig();
  const storePath = resolveStorePath(cfg.session?.store, { agentId: parsed.agentId });
  return resolveSessionEntryByKey(storePath, sessionKey)?.entry as Record<string, unknown> | undefined;
}

/** The origin a session's row records, or undefined for a session with none. */
export function readSessionOrigin(sessionKey: string): MessageOrigin | undefined {
  return originOfSessionRow(sessionKey, readSessionRow(sessionKey));
}

/** Pure. The origin of the last turn a row records (its `lastTurn`, for its current transcript), if any. */
export function lastTurnOriginOfSessionRow(entry: Record<string, unknown> | undefined): MessageOrigin | undefined {
  const stored = entry?.lastTurn as
    | { sessionId?: unknown; turn?: { inputProvenance?: { origin?: unknown }; messageOrigin?: unknown } }
    | undefined;
  if (!stored || stored.sessionId !== entry?.sessionId) {
    return undefined;
  }
  const origin = stored.turn?.inputProvenance?.origin ?? stored.turn?.messageOrigin;
  return isMessageOrigin(origin) ? origin : undefined;
}

/**
 * Pure. The origin a row gives the work its session created (a message it
 * queued, a timer or job it set): the origin it was started with, else the
 * one its last turn records, else the operator's for a chat the operator's
 * own turns have driven (`ownerAuthority`). None when the row shows none of
 * these, which counts as outside.
 */
export function creatorOriginOfSessionRow(
  sessionKey: string,
  entry: Record<string, unknown> | undefined,
): MessageOrigin | undefined {
  return (
    originOfSessionRow(sessionKey, entry) ??
    lastTurnOriginOfSessionRow(entry) ??
    (entry?.ownerAuthority === true ? "operator" : undefined)
  );
}

/** The origin a session's row gives the work it created (`creatorOriginOfSessionRow`). */
export function readSessionCreatorOrigin(sessionKey: string): MessageOrigin | undefined {
  return creatorOriginOfSessionRow(sessionKey, readSessionRow(sessionKey));
}

/** The origin of the last turn a session's row records, or undefined. */
export function readSessionLastTurnOrigin(sessionKey: string): MessageOrigin | undefined {
  return lastTurnOriginOfSessionRow(readSessionRow(sessionKey));
}

/**
 * The scheduled jobs a session was started with: the jobs the turn that
 * started a helper chat, a teammate's session or a harness session descends
 * from (`scheduledJobs` on its row, with their maker stamps in
 * `scheduledJobMakers`, written beside `messageOrigin` with its parentage and
 * immutable after; `sessions/turn-scheduled-jobs.ts`). Every later turn of the
 * session carries them (the review of lane G, eddd3a0a5b, G1). A row an older
 * build wrote has none, or ids with no stamps.
 */
export function scheduledJobsOfSessionRow(entry: Record<string, unknown> | undefined): ScheduledJobsStamp {
  return normalizeScheduledJobsCarrier(entry);
}

/** The scheduled jobs a session's row records (above). A store that throws is left to throw. */
export function readSessionScheduledJobs(sessionKey: string): ScheduledJobsStamp {
  return scheduledJobsOfSessionRow(readSessionRow(sessionKey));
}

/** Pure. The scheduled jobs the last turn a row records carried (its `lastTurn`, for its current transcript). */
export function lastTurnScheduledJobsOfSessionRow(entry: Record<string, unknown> | undefined): ScheduledJobsStamp {
  const stored = entry?.lastTurn as
    | { sessionId?: unknown; turn?: Record<string, unknown> & { inputProvenance?: Record<string, unknown> } }
    | undefined;
  if (!stored || stored.sessionId !== entry?.sessionId) {
    return {};
  }
  // The turn's own field, under either name an older build stored it by (`storedTurnScheduledJobs`).
  return mergeScheduledJobsCarriers(
    normalizeScheduledJobsCarrier(stored.turn?.inputProvenance),
    normalizeScheduledJobsCarrier({
      scheduledJobs: storedTurnScheduledJobs(stored.turn),
      scheduledJobMakers: stored.turn?.scheduledJobMakers,
    }),
  );
}

/** The scheduled jobs the last turn a session's row records carried, or none. */
export function readSessionLastTurnScheduledJobs(sessionKey: string): ScheduledJobsStamp {
  return lastTurnScheduledJobsOfSessionRow(readSessionRow(sessionKey));
}
