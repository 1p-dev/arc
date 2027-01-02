import { loadConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { resolveSessionEntryByKey } from "../config/sessions/store.js";
import { type InputProvenance, isReceivedSessionMessage } from "./input-provenance.js";
import { isMessageOrigin, type MessageOrigin } from "./message-origin.js";
import {
  isAcpSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
  isVoiceSessionKey,
  parseAgentSessionKey,
} from "./session-key-utils.js";
import { leadKeyOf, leadLinkOf, starterKeyOf } from "./session-lineage.js";
import {
  mergeScheduledJobsCarriers,
  normalizeScheduledJobsCarrier,
  type ScheduledJobsStamp,
  scheduledJobsStamp,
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
  // A helper's, a harness's or any row an agent created with no origin of its own has none: never the operator's by
  // default (PR #205 round 2). Spawns from a turn with no origin still write such rows.
  return undefined;
}

/**
 * Pure. Whether an agent created this session: a helper or a coding harness by its key, or any row an agent's
 * `teammate` start or spawn wrote, which names the session that started it (`spawnedBy`, `reportsTo`), whatever key
 * the session took. Its door says nothing of the operator.
 */
export function agentCreatedSessionRow(sessionKey: string, entry: Record<string, unknown> | undefined): boolean {
  if (isSubagentSessionKey(sessionKey) || isAcpSessionKey(sessionKey)) {
    return true;
  }
  // The one reader of who is above (`sessions/session-lineage.ts`). A chat the dashboard made under another keeps only
  // its `parentSessionKey`; that is the operator's own, not an agent's.
  return leadLinkOf(entry as Parameters<typeof leadLinkOf>[0])?.relation === "spawnedBy";
}

/**
 * What a session's row says of how it started: whether there is a row at all, the origin it records
 * (`originOfSessionRow`), and whether an agent created it (`agentCreatedSessionRow`), read from one row. Throws as the
 * store throws.
 */
export function readSessionStart(sessionKey: string): {
  exists: boolean;
  origin: MessageOrigin | undefined;
  agentCreated: boolean;
} {
  const entry = readSessionRow(sessionKey);
  return {
    exists: entry !== undefined,
    origin: originOfSessionRow(sessionKey, entry),
    agentCreated: agentCreatedSessionRow(sessionKey, entry),
  };
}

/** Whether an agent created this session (`agentCreatedSessionRow`). Throws as the store throws. */
export function readSessionAgentCreated(sessionKey: string): boolean {
  return agentCreatedSessionRow(sessionKey, readSessionRow(sessionKey));
}

/**
 * The external starter recorded on the session row (`startedBy`, e.g. `mcp:<keyId>` from `sessions.create` or
 * `software:<actor>` from a platform caller), or undefined when absent. Throws as the store throws.
 */
export function readSessionStartedBy(sessionKey: string): string | undefined {
  const startedBy = readSessionRow(sessionKey)?.startedBy;
  return typeof startedBy === "string" && startedBy.trim() ? startedBy.trim() : undefined;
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
    return readSessionNoticeOrigin(key);
  } catch {
    return undefined;
  }
}

/** The origin above, for a caller that must tell a session with none from one whose store will not read: throws then. */
export function readSessionNoticeOrigin(sessionKey: string): MessageOrigin | undefined {
  // A scheduled job's own session: its runs, and what it reports, are cron's.
  return readSessionOrigin(sessionKey) ?? (isCronSessionKey(sessionKey) ? "cron" : undefined);
}

export function readSessionRow(sessionKey: string): Record<string, unknown> | undefined {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId) {
    return undefined;
  }
  const cfg = loadConfig();
  const storePath = resolveStorePath(cfg.session?.store, { agentId: parsed.agentId });
  return resolveSessionEntryByKey(storePath, sessionKey)?.entry as Record<string, unknown> | undefined;
}

/** The session a session's row says it reports to (`leadKeyOf`), or undefined for none. Throws as the store throws. */
export function readSessionLeadKey(sessionKey: string): string | undefined {
  return leadKeyOf(readSessionRow(sessionKey) as Parameters<typeof leadKeyOf>[0]) ?? undefined;
}

/**
 * The parent keys a session's row records: its current lead (`leadKeyOf`), its
 * original starter (`starterKeyOf`), and any stored `rootSessionKey` that names
 * another session. Deduplicated, preserving order. Throws as the store throws.
 */
export function readSessionParentKeys(sessionKey: string): string[] {
  const entry = readSessionRow(sessionKey) as
    | (Parameters<typeof leadKeyOf>[0] & { rootSessionKey?: unknown })
    | undefined;
  if (!entry) {
    return [];
  }
  const self = sessionKey.trim().toLowerCase();
  const rawRoot = typeof entry.rootSessionKey === "string" ? entry.rootSessionKey.trim() : "";
  const rootCandidate = rawRoot && rawRoot.toLowerCase() !== self ? rawRoot : null;
  const seen = new Set<string>();
  const parents: string[] = [];
  for (const candidate of [leadKeyOf(entry), starterKeyOf(entry), rootCandidate]) {
    const trimmed = candidate?.trim();
    if (!trimmed) {
      continue;
    }
    const folded = trimmed.toLowerCase();
    if (seen.has(folded)) {
      continue;
    }
    seen.add(folded);
    parents.push(trimmed);
  }
  return parents;
}

/** The origin a session's row records, or undefined for a session with none. */
export function readSessionOrigin(sessionKey: string): MessageOrigin | undefined {
  return originOfSessionRow(sessionKey, readSessionRow(sessionKey));
}

/**
 * Pure. The origin a row gives the work its session created (a message it
 * queued, a timer or job it set): the origin it was started with, and nothing
 * else. Never the operator's by the row's owner authority, nor by an earlier
 * turn's (T-inside-rule, items 15 and 33): a job's maker is only what was
 * recorded when it was set, and a row that records no origin gives none,
 * which counts as outside.
 */
export function creatorOriginOfSessionRow(
  sessionKey: string,
  entry: Record<string, unknown> | undefined,
): MessageOrigin | undefined {
  return originOfSessionRow(sessionKey, entry);
}

/** The origin a session's row gives the work it created (`creatorOriginOfSessionRow`). */
export function readSessionCreatorOrigin(sessionKey: string): MessageOrigin | undefined {
  return creatorOriginOfSessionRow(sessionKey, readSessionRow(sessionKey));
}

function isSharedChatType(value: unknown): boolean {
  return value === "group" || value === "channel";
}

/** Pure. Whether a session's row records a group or channel chat (`chatType`, `origin.chatType`). */
export function sharedChatOfSessionRow(entry: { chatType?: unknown; origin?: unknown } | undefined): boolean {
  const rowOrigin = entry?.origin as { chatType?: unknown } | undefined;
  return isSharedChatType(entry?.chatType) || isSharedChatType(rowOrigin?.chatType);
}

/**
 * Whether a session's row records a group or channel chat (`sharedChatOfSessionRow`): one with senders besides
 * the operator, which the inside rule never counts as theirs (`agents/tools/policy/operator-devices.ts`). False when
 * the store holds no row. Throws as the store throws.
 */
export function readSessionSharedChat(sessionKey: string): boolean {
  return sharedChatOfSessionRow(readSessionRow(sessionKey));
}

/**
 * Pure. The last turn a row records the START of, for its current transcript
 * (`lastTurnStart`, written as every turn starts, `persistSessionTurnStart`):
 * its origin, none when it had none, and its scheduled jobs. Undefined when
 * the row records no start for this transcript. Unlike `lastTurn`, which only
 * a turn that ends with a measured reply writes, it is the session's latest
 * turn whether that turn errored, was stopped or was cut off.
 */
export function lastTurnStartOfSessionRow(
  entry: Record<string, unknown> | undefined,
): ({ origin?: MessageOrigin } & ScheduledJobsStamp) | undefined {
  const stored = entry?.lastTurnStart as Record<string, unknown> | undefined;
  if (!stored || typeof stored !== "object" || stored.sessionId !== entry?.sessionId) {
    return undefined;
  }
  return {
    ...(isMessageOrigin(stored.origin) ? { origin: stored.origin } : {}),
    ...normalizeScheduledJobsCarrier(stored),
  };
}

/**
 * Pure. Whether a row records any turn at all: a start or an end, for this
 * transcript or an earlier one. A system entry in a session with one on record
 * continues a turn, and takes only what that turn's start recorded.
 */
export function lastTurnRecordedOfSessionRow(entry: Record<string, unknown> | undefined): boolean {
  return Boolean(entry?.lastTurnStart || entry?.lastTurn);
}

/** Whether a session's row records any turn (`lastTurnRecordedOfSessionRow`). Throws as the store throws. */
export function readSessionLastTurnRecorded(sessionKey: string): boolean {
  return lastTurnRecordedOfSessionRow(readSessionRow(sessionKey));
}

/**
 * The origin of the latest turn a session's row records the start of (`lastTurnStartOfSessionRow`), or undefined:
 * for a turn with none, and for a row that cannot show its latest turn's start. Never `lastTurn`'s, which may be an
 * earlier turn's.
 */
export function readSessionLastTurnOrigin(sessionKey: string): MessageOrigin | undefined {
  return lastTurnStartOfSessionRow(readSessionRow(sessionKey))?.origin;
}

/**
 * The scheduled jobs a session was started with: the jobs the turn that
 * started a helper chat, a teammate's session or a harness session descends
 * from (`scheduledJobs` on its row, with their maker stamps in
 * `scheduledJobMakers`, written beside `messageOrigin` with its parentage and
 * immutable after; `sessions/turn-scheduled-jobs.ts`). Every later turn of the
 * session carries them (the review of lane G, G1). A row an older
 * build wrote has none, or ids with no stamps.
 */
export function scheduledJobsOfSessionRow(entry: Record<string, unknown> | undefined): ScheduledJobsStamp {
  return normalizeScheduledJobsCarrier(entry);
}

/** The scheduled jobs a session's row records (above). A store that throws is left to throw. */
export function readSessionScheduledJobs(sessionKey: string): ScheduledJobsStamp {
  return scheduledJobsOfSessionRow(readSessionRow(sessionKey));
}

/**
 * Pure. The origin of the last turn a row from before turn starts records the end of (its `lastTurn`, for its current
 * transcript), read only for a session that predates turn starts (`readSessionPredatesTurnStarts`), whose `lastTurn`
 * is its latest turn. Only a message's: one from the operator's own door (`external_user`) or another session
 * (`inter_session`). Never a call's (`telephonyTurn`, a call is never inside, the operator's own number included), and
 * never a system entry's, whose origin the build before may have taken from the chat's door (the #248 delta look,
 * #248-1). Those give none, which is outside.
 */
export function preTurnStartLastTurnOrigin(entry: Record<string, unknown> | undefined): MessageOrigin | undefined {
  const stored = entry?.lastTurn as
    | {
        sessionId?: unknown;
        turn?: {
          inputProvenance?: { kind?: unknown; origin?: unknown };
          messageOrigin?: unknown;
          telephonyTurn?: unknown;
        };
      }
    | undefined;
  if (!stored || stored.sessionId !== entry?.sessionId || stored.turn?.telephonyTurn === true) {
    return undefined;
  }
  const kind = stored.turn?.inputProvenance?.kind;
  if (kind !== "external_user" && kind !== "inter_session") {
    return undefined;
  }
  const origin = stored.turn?.inputProvenance?.origin ?? stored.turn?.messageOrigin;
  return isMessageOrigin(origin) ? origin : undefined;
}

/**
 * The origin and scheduled jobs of the last turn a row from before turn starts records (above); none for a voice
 * call's session, whatever it records. Throws as the store throws.
 */
export function readSessionPreTurnStartLastTurn(sessionKey: string): { origin?: MessageOrigin } & ScheduledJobsStamp {
  if (isVoiceSessionKey(sessionKey)) {
    return {};
  }
  const entry = readSessionRow(sessionKey);
  const origin = preTurnStartLastTurnOrigin(entry);
  return { ...(origin ? { origin } : {}), ...lastTurnScheduledJobsOfSessionRow(entry) };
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
  // Never the jobs of a message another session sent it: those judged that turn only (A-1125-28).
  const provenance = stored.turn?.inputProvenance;
  const received = isReceivedSessionMessage(provenance as InputProvenance | undefined);
  return mergeScheduledJobsCarriers(
    received ? {} : normalizeScheduledJobsCarrier(provenance),
    normalizeScheduledJobsCarrier({
      scheduledJobs: storedTurnScheduledJobs(stored.turn),
      scheduledJobMakers: stored.turn?.scheduledJobMakers,
    }),
  );
}

/** The scheduled jobs the latest turn a session's row records the start of carried (`lastTurnStartOfSessionRow`). */
export function readSessionLastTurnScheduledJobs(sessionKey: string): ScheduledJobsStamp {
  const start = lastTurnStartOfSessionRow(readSessionRow(sessionKey));
  return start ? scheduledJobsStamp(start) : {};
}
