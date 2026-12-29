import { closeSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { isSyntheticUserMessage } from "../sessions/operator-engagement.js";
import { type ParsedVoiceCallStarter, readVoiceCallStartedStarter } from "../voice/call-started-data.js";
import { resolvePrimaryOwnerOperatorId } from "./operator-participation.js";

const log = createSubsystemLogger("sidebar-backfill");

/** Set once the backfill reaches the end of `session_index`. Never set mid-run. */
export const OPERATOR_BACKFILL_DONE_META_KEY = "sidebar_operator_backfill_v1";
/** Resumable cursor: last processed `sessionKey` (ascending PK order). */
export const OPERATOR_BACKFILL_CURSOR_META_KEY = "sidebar_operator_backfill_v1_cursor";
/** Env opt-out for tests or constrained environments. */
export const SKIP_OPERATOR_BACKFILL_ENV = "PLAYER_ONE_SKIP_OPERATOR_BACKFILL";

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_MAX_USER_OFFSETS_PER_SESSION = 20;
const DEFAULT_MAX_SYSTEM_OFFSETS_PER_SESSION = 30;
const DEFAULT_BATCH_YIELD_MS = 25;
const MAX_OFFSET_READ_BYTES = 256 * 1024;

type SessionBackfillCandidate = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  transcriptPath: string;
};

type OffsetRow = {
  byteStart: number;
  byteLen: number;
  timestampMs: number | null;
};

/**
 * Aggregated starter evidence for a `callId` (or across a whole session when a
 * transcript line omits `callId`), combined fail-closed across multiple
 * `call-started` entries:
 * - `non-operator`: at least one matching `call-started` entry recorded a
 *   non-operator or malformed `startedByOrigin` -> reject.
 * - `ambiguous`: multiple matching `call-started` entries disagreed on
 *   `startedByOperatorId` (or mixed attributed and legacy entries under one
 *   `callId`) -> fail closed.
 * - `operator`: every matching `call-started` entry agreed on
 *   `startedByOrigin: "operator"` (and the same `operatorId`, if any).
 * - `absent`: no matching `call-started` entry carried `startedByOrigin`
 *   (legacy pre-T-1214 transcript -> fall back to default primary owner).
 */
export type VoiceCallStarterSummary =
  | { kind: "absent" }
  | { kind: "operator"; operatorId?: string }
  | { kind: "non-operator" }
  | { kind: "ambiguous" };

/**
 * Voice call transport and starter facts extracted from a session's
 * `call-started` `mode-change` system entries so the backfill can distinguish
 * browser fast-voice calls from telephony calls sharing the `:voice:` key
 * shape, reject non-operator calls, and attribute operator calls to the
 * authenticated starter (`startedByOperatorId`).
 */
export type VoiceTranscriptCallContext = {
  telephonyCallIds: ReadonlySet<string>;
  nonTelephonyCallIds: ReadonlySet<string>;
  hasTelephonyCall: boolean;
  hasNonTelephonyCall: boolean;
  callStartersById?: ReadonlyMap<string, VoiceCallStarterSummary>;
  sessionStarter?: VoiceCallStarterSummary;
};

export type MutableVoiceTranscriptCallContext = {
  telephonyCallIds: Set<string>;
  nonTelephonyCallIds: Set<string>;
  hasTelephonyCall: boolean;
  hasNonTelephonyCall: boolean;
  callStartersById?: Map<string, VoiceCallStarterSummary>;
  sessionStarter?: VoiceCallStarterSummary;
};

export type OperatorTurnAttribution = {
  lastAt: string;
  /**
   * Authenticated operator id recorded on the turn (for example from a voice
   * `call-started` entry's `startedByOperatorId`). Absent for turns that carry
   * no explicit operator id and therefore fall back to the primary owner.
   */
  operatorId?: string;
};

/**
 * Legacy pre-provenance text markers that are never human-authored words
 * (system notices, mid-turn teammate relays, and synthetic prompt prefixes).
 */
const LEGACY_NON_HUMAN_PREFIXES: readonly string[] = ["[system]", "[Mid-turn message from agent", "[Job complete]"];

const UNTRUSTED_SENDER_ENVELOPE_MARKERS: readonly string[] = [
  "Conversation info (untrusted metadata):",
  "Sender (untrusted metadata):",
];

const OPERATOR_AA_SESSION_KEY_RE = /^agent:[^:]+:aa:[^:]+$/;
const VOICE_SESSION_KEY_RE = /^agent:[^:]+:voice:[^:]+$/;

/**
 * Strict allowlist for operator dashboard webchat keys (`agent:<agentId>:aa:<chatId>`).
 * Rejects telephony (`:voice:`), share members (`:dashboard:`), email (`:email:`),
 * OpenAI-compatible API callers (`:openai*`), channel keys (`:direct:`, `:group:`),
 * automation (`:cron:`, `:flowdown:`, `:a2a:`, `:subagent:`, `:acp:`, `agent:engram:sleep:`),
 * `:main`, and ad-hoc CLI probe keys.
 */
export function isOperatorAaSessionKey(sessionKey: string): boolean {
  return OPERATOR_AA_SESSION_KEY_RE.test(sessionKey.trim());
}

export function isVoiceSessionKey(sessionKey: string): boolean {
  return VOICE_SESSION_KEY_RE.test(sessionKey.trim());
}

function isEmailSessionKey(sessionKey: string): boolean {
  const lower = sessionKey.toLowerCase();
  return lower.includes(":email:") || lower.includes(":gmail:");
}

function isExcludedKeyForBackfill(sessionKey: string): boolean {
  return (
    sessionKey.startsWith("agent:engram:sleep:") ||
    sessionKey.includes(":cron:") ||
    sessionKey.includes(":flowdown:") ||
    sessionKey.includes(":a2a:") ||
    sessionKey.includes(":group:") ||
    isEmailSessionKey(sessionKey)
  );
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("\n");
}

function isLegacyNonHumanText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return true;
  }
  if (isSyntheticUserMessage(trimmed)) {
    return true;
  }
  return LEGACY_NON_HUMAN_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function hasUntrustedSenderEnvelope(text: string, msg: Record<string, unknown>): boolean {
  if (typeof msg.senderLabel === "string" && msg.senderLabel.trim().length > 0) {
    return true;
  }
  return UNTRUSTED_SENDER_ENVELOPE_MARKERS.some((marker) => text.includes(marker));
}

function mergeVoiceCallStarterSummary(
  prev: VoiceCallStarterSummary | undefined,
  next: ParsedVoiceCallStarter,
): VoiceCallStarterSummary {
  if (prev?.kind === "non-operator" || next.kind === "non-operator") {
    return { kind: "non-operator" };
  }
  if (prev?.kind === "ambiguous") {
    return { kind: "ambiguous" };
  }
  if (!prev) {
    if (next.kind === "absent") {
      return { kind: "absent" };
    }
    return next.operatorId ? { kind: "operator", operatorId: next.operatorId } : { kind: "operator" };
  }
  if (prev.kind === "absent") {
    if (next.kind === "absent") {
      return { kind: "absent" };
    }
    return next.operatorId ? { kind: "ambiguous" } : { kind: "operator" };
  }
  // prev.kind === "operator"
  if (next.kind === "absent") {
    return prev.operatorId ? { kind: "ambiguous" } : { kind: "operator" };
  }
  if (prev.operatorId === next.operatorId) {
    return prev;
  }
  return { kind: "ambiguous" };
}

/**
 * Inspect a parsed `mode-change` / system transcript entry for a voice
 * `call-started` record and record its transport (telephony vs non-telephony)
 * and authenticated starter metadata (`startedByOrigin`, `startedByOperatorId`).
 *
 * `appendSystemEntry` persists `mode-change` system entries as `role: "user"`
 * rows carrying `provenance: { kind: "internal_system" }` and
 * `playerOneSystem: { type: "mode-change", data: { event: "call-started", ... } }`.
 * Legacy `role: "system"` entries carry top-level `data`. Non-system user turns
 * are ignored so caller-supplied fields can never spoof a call-start marker.
 */
export function recordVoiceCallStartEntry(parsed: unknown, acc: MutableVoiceTranscriptCallContext): void {
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  const record = parsed as Record<string, unknown>;
  const nested = record.message;
  const container = (nested && typeof nested === "object" ? nested : record) as Record<string, unknown>;
  const role = typeof container.role === "string" ? container.role : typeof record.role === "string" ? record.role : "";
  const prov = (container.provenance ?? record.provenance) as Record<string, unknown> | undefined;
  const isInternalSystem = Boolean(prov && typeof prov === "object" && prov.kind === "internal_system");
  if ((role === "user" && !isInternalSystem) || role === "assistant" || role === "toolResult") {
    return;
  }
  const p1s =
    (container.playerOneSystem && typeof container.playerOneSystem === "object"
      ? (container.playerOneSystem as Record<string, unknown>)
      : undefined) ??
    (record.playerOneSystem && typeof record.playerOneSystem === "object"
      ? (record.playerOneSystem as Record<string, unknown>)
      : undefined);
  const rawData =
    (p1s?.data && typeof p1s.data === "object" ? p1s.data : undefined) ??
    (container.data && typeof container.data === "object" ? container.data : undefined) ??
    (record.data && typeof record.data === "object" ? record.data : undefined);
  if (!rawData || typeof rawData !== "object") {
    return;
  }
  const data = rawData as Record<string, unknown>;
  const event = typeof data.event === "string" ? data.event.trim() : "";
  const isVoiceCallStart =
    event === "call-started" || (!event && data.surface === "voice" && typeof data.transport === "string");
  if (!isVoiceCallStart) {
    return;
  }
  const transport = typeof data.transport === "string" ? data.transport.trim().toLowerCase() : "";
  const callId = typeof data.callId === "string" ? data.callId.trim() : "";
  if (transport === "telephony") {
    acc.hasTelephonyCall = true;
    acc.sessionStarter = { kind: "non-operator" };
    if (callId) {
      acc.telephonyCallIds.add(callId);
      acc.callStartersById ??= new Map();
      acc.callStartersById.set(callId, { kind: "non-operator" });
    }
    return;
  }
  const starter = readVoiceCallStartedStarter(data);
  if (transport) {
    acc.hasNonTelephonyCall = true;
    acc.sessionStarter = mergeVoiceCallStarterSummary(acc.sessionStarter, starter);
    if (callId) {
      acc.nonTelephonyCallIds.add(callId);
      acc.callStartersById ??= new Map();
      acc.callStartersById.set(callId, mergeVoiceCallStarterSummary(acc.callStartersById.get(callId), starter));
    }
  } else if (starter.kind === "non-operator") {
    acc.sessionStarter = { kind: "non-operator" };
    if (callId) {
      acc.callStartersById ??= new Map();
      acc.callStartersById.set(callId, { kind: "non-operator" });
    }
  }
}

/**
 * Decide whether one parsed transcript line (whose `chat_history_offsets.role`
 * is `'user'`) is a genuine human-operator turn, returning its ISO timestamp
 * and, when recorded on the call's `call-started` entry, its authenticated
 * `operatorId`.
 *
 * Fail-closed allowlist (D-1212 / T-1214):
 * 1. Explicit `provenance: { kind: "external_user", origin: "operator" }` is
 *    admitted on non-email chats (covering `:aa:`, `:main`, and owner channel DMs).
 * 2. Pre-origin `external_user` lines and pre-provenance lines are admitted
 *    ONLY on exact operator webchat keys (`agent:<id>:aa:<id>`) without
 *    untrusted-sender envelopes or synthetic/system prefixes. `:main`, `:voice:`,
 *    `:dashboard:`, `:email:`, `:openai*`, `:direct:`, `:group:`, and CLI probe
 *    keys fail closed without explicit `origin: "operator"`.
 * 3. `remoteLiveVoice.speaker === "operator"` lines (which do not carry
 *    `provenance`) are admitted ONLY when confirmed non-telephony via the
 *    transcript's `call-started` records. When `call-started` carries
 *    `startedByOrigin`, non-operator, malformed, or conflicting starters fail
 *    closed (even on `:aa:`), and `startedByOperatorId` is returned when present.
 */
export function extractOperatorTurnAttribution(
  sessionKey: string,
  parsed: unknown,
  fallbackTimestampMs: number | null,
  voiceContext?: VoiceTranscriptCallContext,
): OperatorTurnAttribution | null {
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  if (isExcludedKeyForBackfill(sessionKey)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const nested = record.message;
  const msg = (nested && typeof nested === "object" ? nested : record) as Record<string, unknown>;

  const rawTs = msg.timestamp ?? msg.createdAt ?? record.timestamp ?? record.createdAt ?? fallbackTimestampMs;
  const tsMs = typeof rawTs === "number" ? rawTs : typeof rawTs === "string" && rawTs.trim() ? Date.parse(rawTs) : NaN;
  if (!Number.isFinite(tsMs) || tsMs <= 0) {
    return null;
  }
  const iso = new Date(tsMs).toISOString();
  const text = extractMessageText(msg.content);

  const prov = (msg.provenance ?? record.provenance) as Record<string, unknown> | undefined;
  if (prov && typeof prov === "object") {
    const kind = typeof prov.kind === "string" ? prov.kind : undefined;
    const origin = typeof prov.origin === "string" ? prov.origin : undefined;
    const sourceChannel = typeof prov.sourceChannel === "string" ? prov.sourceChannel.trim().toLowerCase() : undefined;
    if (kind === "inter_session" || kind === "internal_system" || kind === "remote_peer") {
      return null;
    }
    if (
      sourceChannel === "email" ||
      sourceChannel === "gmail" ||
      sourceChannel === "telephony" ||
      sourceChannel === "phone"
    ) {
      return null;
    }
    if (origin !== undefined) {
      if (kind === "external_user" && origin === "operator" && !isEmailSessionKey(sessionKey)) {
        return { lastAt: iso };
      }
      return null;
    }
    // Pre-origin `external_user` line (July-Nov 2026): fail closed outside
    // exact operator webchat keys (`agent:<id>:aa:<id>`).
    if (
      kind === "external_user" &&
      isOperatorAaSessionKey(sessionKey) &&
      !hasUntrustedSenderEnvelope(text, msg) &&
      !isLegacyNonHumanText(text)
    ) {
      return { lastAt: iso };
    }
    return null;
  }

  // Fast-voice / remote live voice user lines carry `remoteLiveVoice.speaker === "operator"`,
  // including telephony calls (`voice/realtime-transcript.ts`). Gate on the call's
  // `call-started` transport and starter records so telephony, api-origin, and
  // conflicting callers never leak in and co-admin calls credit their starter.
  const rlv = (msg.remoteLiveVoice ?? record.remoteLiveVoice) as Record<string, unknown> | undefined;
  if (rlv && typeof rlv === "object" && rlv.speaker === "operator") {
    const callId = typeof rlv.callId === "string" ? rlv.callId.trim() : "";
    if (voiceContext) {
      if (callId && voiceContext.telephonyCallIds.has(callId)) {
        return null;
      }
      if (!callId && voiceContext.hasTelephonyCall) {
        return null;
      }
    }
    const starter = voiceContext
      ? callId
        ? voiceContext.callStartersById?.get(callId)
        : voiceContext.sessionStarter
      : undefined;
    if (starter?.kind === "non-operator" || starter?.kind === "ambiguous") {
      return null;
    }
    const confirmedNonTelephony = voiceContext
      ? callId
        ? voiceContext.nonTelephonyCallIds.has(callId)
        : voiceContext.hasNonTelephonyCall && !voiceContext.hasTelephonyCall
      : false;
    if (starter?.kind === "operator" && confirmedNonTelephony) {
      return starter.operatorId ? { lastAt: iso, operatorId: starter.operatorId } : { lastAt: iso };
    }
    if (isVoiceSessionKey(sessionKey)) {
      return confirmedNonTelephony ? { lastAt: iso } : null;
    }
    if (isOperatorAaSessionKey(sessionKey)) {
      return { lastAt: iso };
    }
    return null;
  }

  // Pre-provenance transcript line: strict allowlist of exact operator webchat
  // keys (`agent:<id>:aa:<id>`) only, rejecting untrusted-sender envelopes and
  // synthetic/system text.
  if (!isOperatorAaSessionKey(sessionKey)) {
    return null;
  }
  if (hasUntrustedSenderEnvelope(text, msg) || isLegacyNonHumanText(text)) {
    return null;
  }
  return { lastAt: iso };
}

/**
 * Decide whether one parsed transcript line (whose `chat_history_offsets.role`
 * is `'user'`) is a genuine human-operator turn, and return its ISO timestamp.
 */
export function extractOperatorTurnTimestamp(
  sessionKey: string,
  parsed: unknown,
  fallbackTimestampMs: number | null,
  voiceContext?: VoiceTranscriptCallContext,
): string | null {
  return extractOperatorTurnAttribution(sessionKey, parsed, fallbackTimestampMs, voiceContext)?.lastAt ?? null;
}

export type TranscriptParticipationCollector = {
  /** Feed one raw JSONL entry line (below the session header) while streaming a transcript. */
  observeLine: (line: string) => void;
  /** Resolve the latest operator turn(s) observed once the full transcript stream has ended. */
  finish: () => OperatorTurnAttribution[];
};

function parsedEntryTimestampMs(parsed: unknown): number {
  if (!parsed || typeof parsed !== "object") {
    return Number.NaN;
  }
  const record = parsed as Record<string, unknown>;
  const nested = record.message;
  const msg = (nested && typeof nested === "object" ? nested : record) as Record<string, unknown>;
  const rawTs = msg.timestamp ?? msg.createdAt ?? record.timestamp ?? record.createdAt;
  return typeof rawTs === "number" ? rawTs : typeof rawTs === "string" && rawTs.trim() ? Date.parse(rawTs) : Number.NaN;
}

/**
 * Streaming single-pass collector for `restoreChatSession`: reuses the exact
 * same `recordVoiceCallStartEntry` and `extractOperatorTurnAttribution` rules
 * as the backfill without opening or scanning the transcript a second time.
 */
export function createTranscriptParticipationCollector(sessionKey: string): TranscriptParticipationCollector {
  if (isExcludedKeyForBackfill(sessionKey)) {
    return { observeLine: () => {}, finish: () => [] };
  }
  const voiceContext: MutableVoiceTranscriptCallContext = {
    telephonyCallIds: new Set<string>(),
    nonTelephonyCallIds: new Set<string>(),
    hasTelephonyCall: false,
    hasNonTelephonyCall: false,
    callStartersById: new Map<string, VoiceCallStarterSummary>(),
  };
  let latestNonVoice: OperatorTurnAttribution | null = null;
  const latestVoiceByCallId = new Map<string, { tsMs: number; parsed: unknown }>();

  const observeLine = (line: string): void => {
    const maybeVoiceStart = line.includes("call-started") || (line.includes('"voice"') && line.includes('"transport"'));
    const maybeUserTurn = line.includes('"user"') || line.includes('"remoteLiveVoice"');
    if (!maybeVoiceStart && !maybeUserTurn) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (maybeVoiceStart) {
      recordVoiceCallStartEntry(parsed, voiceContext);
    }
    if (!maybeUserTurn || !parsed || typeof parsed !== "object") {
      return;
    }
    const record = parsed as Record<string, unknown>;
    const nested = record.message;
    const msg = (nested && typeof nested === "object" ? nested : record) as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : typeof record.role === "string" ? record.role : "";
    if (role !== "user") {
      return;
    }
    const prov = (msg.provenance ?? record.provenance) as Record<string, unknown> | undefined;
    const rlv = (msg.remoteLiveVoice ?? record.remoteLiveVoice) as Record<string, unknown> | undefined;
    if (!(prov && typeof prov === "object") && rlv && typeof rlv === "object" && rlv.speaker === "operator") {
      const tsMs = parsedEntryTimestampMs(parsed);
      if (!Number.isFinite(tsMs) || tsMs <= 0) {
        return;
      }
      const callId = typeof rlv.callId === "string" ? rlv.callId.trim() : "";
      const prev = latestVoiceByCallId.get(callId);
      if (!prev || tsMs >= prev.tsMs) {
        latestVoiceByCallId.set(callId, { tsMs, parsed });
      }
      return;
    }
    const turn = extractOperatorTurnAttribution(sessionKey, parsed, null);
    if (turn && (!latestNonVoice || turn.lastAt > latestNonVoice.lastAt)) {
      latestNonVoice = turn;
    }
  };

  const finish = (): OperatorTurnAttribution[] => {
    const byOperator = new Map<string, OperatorTurnAttribution>();
    const recordTurn = (turn: OperatorTurnAttribution): void => {
      const bucket = turn.operatorId ?? "";
      const prev = byOperator.get(bucket);
      if (!prev || turn.lastAt > prev.lastAt) {
        byOperator.set(bucket, turn);
      }
    };
    if (latestNonVoice) {
      recordTurn(latestNonVoice);
    }
    for (const candidate of latestVoiceByCallId.values()) {
      const turn = extractOperatorTurnAttribution(sessionKey, candidate.parsed, null, voiceContext);
      if (turn) {
        recordTurn(turn);
      }
    }
    return [...byOperator.values()];
  };

  return { observeLine, finish };
}

/**
 * Fast (<20 ms) idempotent seed from `session_index.lastExternalUserAt` gated
 * strictly to exact operator webchat keys (`agent:<agentId>:aa:<chatId>`).
 *
 * Excludes telephony (`:voice:`), share members (`:dashboard:`), email,
 * OpenAI-compatible callers, channels, `:main`, and CLI probe keys — those are
 * handled fail-closed by the async transcript pass (`origin === "operator"` or
 * confirmed non-telephony browser voice).
 */
export function seedOperatorParticipationFromIndex(
  db: DatabaseSync = getPlayerOneDb(),
  operatorId: string = resolvePrimaryOwnerOperatorId(db),
): number {
  const result = db
    .prepare(
      `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
       SELECT ?, sessionKey, lastExternalUserAt, projectId, agentId
         FROM session_index
        WHERE deletedAt IS NULL
          AND lastExternalUserAt IS NOT NULL
          AND length(trim(lastExternalUserAt)) > 0
          AND chatKind IN ('chat', 'helper')
          AND sessionKey LIKE 'agent:%:aa:%'
          AND sessionKey NOT LIKE 'agent:%:aa:%:%'
          AND sessionKey NOT LIKE 'agent:engram:sleep:%'
          AND sessionKey NOT LIKE '%:a2a:%'
          AND sessionKey NOT LIKE '%:cron:%'
          AND sessionKey NOT LIKE '%:flowdown:%'
          AND sessionKey NOT LIKE '%:direct:%'
          AND sessionKey NOT LIKE '%:group:%'
          AND sessionKey NOT LIKE '%:email:%'
          AND sessionKey NOT LIKE '%:gmail:%'
          AND sessionKey NOT LIKE '%:voice:%'
          AND sessionKey NOT LIKE '%:dashboard:%'
          AND sessionKey NOT LIKE '%:openai%'
          AND sessionKey NOT LIKE '%:subagent:%'
          AND sessionKey NOT LIKE '%:acp:%'
       ON CONFLICT(operator_id, session_key) DO UPDATE SET
         last_at = CASE
           WHEN excluded.last_at > session_operator_last.last_at THEN excluded.last_at
           ELSE session_operator_last.last_at
         END,
         project_id = excluded.project_id,
         agent_id = excluded.agent_id`,
    )
    .run(operatorId);
  return Number(result.changes ?? 0);
}

function readParsedOffsetSync(fd: number, offset: OffsetRow): unknown {
  if (offset.byteLen <= 0 || offset.byteLen > MAX_OFFSET_READ_BYTES) {
    return undefined;
  }
  const buffer = Buffer.allocUnsafe(offset.byteLen);
  const bytesRead = readSync(fd, buffer, 0, offset.byteLen, offset.byteStart);
  if (bytesRead <= 0) {
    return undefined;
  }
  try {
    return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } catch {
    return undefined;
  }
}

function mergeDistinctOffsets(first: readonly OffsetRow[], second: readonly OffsetRow[]): OffsetRow[] {
  const seen = new Set<number>();
  const merged: OffsetRow[] = [];
  for (const row of first) {
    if (!seen.has(row.byteStart)) {
      seen.add(row.byteStart);
      merged.push(row);
    }
  }
  for (const row of second) {
    if (!seen.has(row.byteStart)) {
      seen.add(row.byteStart);
      merged.push(row);
    }
  }
  return merged;
}

/**
 * Synchronous bounded lookup used by the boot-once `:voice:` backfill migration
 * inside the migration runner's transaction. Returns the attribution (`lastAt`
 * and optional authenticated `operatorId`) of the latest confirmed non-telephony
 * `remoteLiveVoice.speaker === "operator"` turn in `transcriptPath`, or `null`
 * when absent, telephony, or non-operator.
 */
export function findConfirmedNonTelephonyVoiceTurnSync(params: {
  db: DatabaseSync;
  sessionKey: string;
  sessionId: string;
  transcriptPath: string;
  maxUserOffsets?: number;
  maxCallStartOffsetsPerEdge?: number;
}): OperatorTurnAttribution | null {
  if (!isVoiceSessionKey(params.sessionKey) || !params.transcriptPath) {
    return null;
  }
  const maxUserOffsets = Math.max(1, Math.min(params.maxUserOffsets ?? DEFAULT_MAX_USER_OFFSETS_PER_SESSION, 100));
  const maxEdge = Math.max(
    1,
    Math.min(params.maxCallStartOffsetsPerEdge ?? DEFAULT_MAX_SYSTEM_OFFSETS_PER_SESSION, 100),
  );
  const userOffsets = params.db
    .prepare(
      `SELECT byteStart, byteLen, timestampMs
         FROM chat_history_offsets
        WHERE sessionId = ?
          AND role = 'user'
     ORDER BY seq DESC
        LIMIT ?`,
    )
    .all(params.sessionId, maxUserOffsets) as OffsetRow[];
  if (userOffsets.length === 0) {
    return null;
  }

  let fd: number;
  try {
    fd = openSync(params.transcriptPath, "r");
  } catch {
    return null;
  }
  try {
    const earliest = params.db
      .prepare(
        `SELECT byteStart, byteLen, timestampMs
           FROM chat_history_offsets
          WHERE sessionId = ?
            AND role IN ('user', 'system')
       ORDER BY seq ASC
          LIMIT ?`,
      )
      .all(params.sessionId, maxEdge) as OffsetRow[];
    const latest = params.db
      .prepare(
        `SELECT byteStart, byteLen, timestampMs
           FROM chat_history_offsets
          WHERE sessionId = ?
            AND role IN ('user', 'system')
       ORDER BY seq DESC
          LIMIT ?`,
      )
      .all(params.sessionId, maxEdge) as OffsetRow[];
    const voiceContext: MutableVoiceTranscriptCallContext = {
      telephonyCallIds: new Set<string>(),
      nonTelephonyCallIds: new Set<string>(),
      hasTelephonyCall: false,
      hasNonTelephonyCall: false,
      callStartersById: new Map<string, VoiceCallStarterSummary>(),
    };
    for (const offset of mergeDistinctOffsets(earliest, latest)) {
      const parsed = readParsedOffsetSync(fd, offset);
      if (parsed !== undefined) {
        recordVoiceCallStartEntry(parsed, voiceContext);
      }
    }
    if (!voiceContext.hasNonTelephonyCall) {
      return null;
    }
    for (const offset of userOffsets) {
      const parsed = readParsedOffsetSync(fd, offset);
      if (parsed === undefined || !hasRemoteLiveVoiceField(parsed)) {
        continue;
      }
      const turn = extractOperatorTurnAttribution(params.sessionKey, parsed, offset.timestampMs, voiceContext);
      if (turn) {
        return turn;
      }
    }
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error on read-only transcript fd.
    }
  }
}

async function readParsedOffset(handle: Awaited<ReturnType<typeof open>>, offset: OffsetRow): Promise<unknown> {
  if (offset.byteLen <= 0 || offset.byteLen > MAX_OFFSET_READ_BYTES) {
    return undefined;
  }
  const buffer = Buffer.allocUnsafe(offset.byteLen);
  const { bytesRead } = await handle.read(buffer, 0, offset.byteLen, offset.byteStart);
  if (bytesRead <= 0) {
    return undefined;
  }
  try {
    return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } catch {
    return undefined;
  }
}

async function loadVoiceCallContext(
  handle: Awaited<ReturnType<typeof open>>,
  systemOffsets: readonly OffsetRow[],
): Promise<VoiceTranscriptCallContext> {
  const acc: MutableVoiceTranscriptCallContext = {
    telephonyCallIds: new Set<string>(),
    nonTelephonyCallIds: new Set<string>(),
    hasTelephonyCall: false,
    hasNonTelephonyCall: false,
    callStartersById: new Map<string, VoiceCallStarterSummary>(),
  };
  for (const offset of systemOffsets) {
    const parsed = await readParsedOffset(handle, offset);
    if (parsed !== undefined) {
      recordVoiceCallStartEntry(parsed, acc);
    }
  }
  return acc;
}

function hasMultipleAttributedOperators(voiceContext: VoiceTranscriptCallContext | undefined): boolean {
  if (!voiceContext?.callStartersById || voiceContext.callStartersById.size < 2) {
    return false;
  }
  const seen = new Set<string>();
  for (const starter of voiceContext.callStartersById.values()) {
    if (starter.kind === "operator" && starter.operatorId) {
      seen.add(starter.operatorId);
      if (seen.size > 1) {
        return true;
      }
    }
  }
  return false;
}

function hasRemoteLiveVoiceField(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  const nested = record.message;
  const msg = (nested && typeof nested === "object" ? nested : record) as Record<string, unknown>;
  const rlv = msg.remoteLiveVoice ?? record.remoteLiveVoice;
  return Boolean(rlv && typeof rlv === "object");
}

async function findOperatorTurnsInTranscript(
  candidate: SessionBackfillCandidate,
  userOffsets: readonly OffsetRow[],
  loadSystemOffsets: () => readonly OffsetRow[],
): Promise<OperatorTurnAttribution[]> {
  if (userOffsets.length === 0 || !candidate.transcriptPath) {
    return [];
  }
  let handle;
  try {
    handle = await open(candidate.transcriptPath, "r");
  } catch {
    return [];
  }
  let voiceContext: VoiceTranscriptCallContext | undefined;
  const ensureVoiceContext = async (): Promise<VoiceTranscriptCallContext> => {
    if (!voiceContext) {
      voiceContext = await loadVoiceCallContext(handle, loadSystemOffsets());
    }
    return voiceContext;
  };
  try {
    const byOperator = new Map<string, OperatorTurnAttribution>();
    let collectAllOperators = false;
    for (const offset of userOffsets) {
      const parsed = await readParsedOffset(handle, offset);
      if (parsed === undefined) {
        continue;
      }
      const needsVoiceCtx = isVoiceSessionKey(candidate.sessionKey) || hasRemoteLiveVoiceField(parsed);
      const ctx = needsVoiceCtx ? await ensureVoiceContext() : undefined;
      if (ctx && !collectAllOperators && hasMultipleAttributedOperators(ctx)) {
        collectAllOperators = true;
      }
      const turn = extractOperatorTurnAttribution(candidate.sessionKey, parsed, offset.timestampMs, ctx);
      if (!turn) {
        continue;
      }
      const bucket = turn.operatorId ?? "";
      if (!byOperator.has(bucket)) {
        byOperator.set(bucket, turn);
      }
      if (turn.operatorId) {
        collectAllOperators = true;
      }
      if (!collectAllOperators) {
        break;
      }
    }
    return [...byOperator.values()];
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export type OperatorBackfillBatchResult = {
  done: boolean;
  scanned: number;
  recorded: number;
  cursor: string | null;
};

/**
 * Process one bounded, idempotent, resumable batch of `session_index` rows.
 *
 * Advances `OPERATOR_BACKFILL_CURSOR_META_KEY` inside the same transaction as
 * the batch's writes, and sets `OPERATOR_BACKFILL_DONE_META_KEY` only after the
 * final batch finishes. Restarting mid-run resumes cleanly from the saved cursor.
 */
export async function runOperatorParticipationBackfillBatch(
  params: {
    db?: DatabaseSync;
    operatorId?: string;
    batchSize?: number;
    maxUserOffsetsPerSession?: number;
  } = {},
): Promise<OperatorBackfillBatchResult> {
  const db = params.db ?? getPlayerOneDb();
  const doneRow = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY) as
    | { value?: unknown }
    | undefined;
  if (typeof doneRow?.value === "string" && doneRow.value.trim().length > 0) {
    return { done: true, scanned: 0, recorded: 0, cursor: null };
  }

  const batchSize = Math.max(1, Math.min(params.batchSize ?? DEFAULT_BATCH_SIZE, 200));
  const maxOffsets = Math.max(
    1,
    Math.min(params.maxUserOffsetsPerSession ?? DEFAULT_MAX_USER_OFFSETS_PER_SESSION, 100),
  );
  const cursorRow = db
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(OPERATOR_BACKFILL_CURSOR_META_KEY) as { value?: unknown } | undefined;
  const cursor = typeof cursorRow?.value === "string" ? cursorRow.value : "";

  // Walks `session_index` in primary-key order (`sessionKey > ?`), never a full scan.
  const candidates = db
    .prepare(
      `SELECT s.sessionKey, s.sessionId, s.agentId, s.projectId, h.transcriptPath
         FROM session_index s
         JOIN chat_history_index h ON h.sessionId = s.sessionId
        WHERE s.deletedAt IS NULL
          AND s.messageCount >= 1
          AND s.sessionKey > ?
     ORDER BY s.sessionKey ASC
        LIMIT ?`,
    )
    .all(cursor, batchSize) as SessionBackfillCandidate[];

  if (candidates.length === 0) {
    const finish = () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(OPERATOR_BACKFILL_DONE_META_KEY, new Date().toISOString());
        db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(OPERATOR_BACKFILL_CURSOR_META_KEY);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
    if (params.db) {
      finish();
    } else {
      await runPlayerOneDbWrite(finish);
    }
    return { done: true, scanned: 0, recorded: 0, cursor: null };
  }

  const readUserOffsetsStmt = db.prepare(
    `SELECT byteStart, byteLen, timestampMs
       FROM chat_history_offsets
      WHERE sessionId = ?
        AND role = 'user'
   ORDER BY seq DESC
      LIMIT ?`,
  );
  // `appendSystemEntry` stores `mode-change` (`call-started`) entries as
  // `role = 'user'` with `provenance.kind = 'internal_system'`, while legacy
  // fixtures used `role = 'system'`. Scan both the start and end of the session
  // so long voice transcripts still see their opening `call-started` record.
  const readEarliestVoiceSystemOffsetsStmt = db.prepare(
    `SELECT byteStart, byteLen, timestampMs
       FROM chat_history_offsets
      WHERE sessionId = ?
        AND role IN ('user', 'system')
   ORDER BY seq ASC
      LIMIT ?`,
  );
  const readLatestVoiceSystemOffsetsStmt = db.prepare(
    `SELECT byteStart, byteLen, timestampMs
       FROM chat_history_offsets
      WHERE sessionId = ?
        AND role IN ('user', 'system')
   ORDER BY seq DESC
      LIMIT ?`,
  );

  const hits: Array<{
    operatorId?: string;
    sessionKey: string;
    agentId: string;
    projectId: string;
    lastAt: string;
  }> = [];
  for (const candidate of candidates) {
    if (isExcludedKeyForBackfill(candidate.sessionKey)) {
      continue;
    }
    const userOffsets = readUserOffsetsStmt.all(candidate.sessionId, maxOffsets) as OffsetRow[];
    const turns = await findOperatorTurnsInTranscript(candidate, userOffsets, () =>
      mergeDistinctOffsets(
        readEarliestVoiceSystemOffsetsStmt.all(
          candidate.sessionId,
          DEFAULT_MAX_SYSTEM_OFFSETS_PER_SESSION,
        ) as OffsetRow[],
        readLatestVoiceSystemOffsetsStmt.all(
          candidate.sessionId,
          DEFAULT_MAX_SYSTEM_OFFSETS_PER_SESSION,
        ) as OffsetRow[],
      ),
    );
    for (const turn of turns) {
      hits.push({
        ...(turn.operatorId ? { operatorId: turn.operatorId } : {}),
        sessionKey: candidate.sessionKey,
        agentId: candidate.agentId,
        projectId: candidate.projectId,
        lastAt: turn.lastAt,
      });
    }
  }

  const nextCursor = candidates[candidates.length - 1].sessionKey;
  const reachedEnd = candidates.length < batchSize;

  const commitBatch = () => {
    const defaultOperatorId = params.operatorId?.trim() || resolvePrimaryOwnerOperatorId(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      const upsert = db.prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(operator_id, session_key) DO UPDATE SET
           last_at = CASE
             WHEN excluded.last_at > session_operator_last.last_at THEN excluded.last_at
             ELSE session_operator_last.last_at
           END,
           project_id = excluded.project_id,
           agent_id = excluded.agent_id`,
      );
      for (const hit of hits) {
        upsert.run(hit.operatorId ?? defaultOperatorId, hit.sessionKey, hit.lastAt, hit.projectId, hit.agentId);
      }
      if (reachedEnd) {
        db.prepare(
          `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(OPERATOR_BACKFILL_DONE_META_KEY, new Date().toISOString());
        db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(OPERATOR_BACKFILL_CURSOR_META_KEY);
      } else {
        db.prepare(
          `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(OPERATOR_BACKFILL_CURSOR_META_KEY, nextCursor);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  if (params.db) {
    commitBatch();
  } else {
    await runPlayerOneDbWrite(commitBatch);
  }

  return {
    done: reachedEnd,
    scanned: candidates.length,
    recorded: hits.length,
    cursor: reachedEnd ? null : nextCursor,
  };
}

let activeBackfillTimer: ReturnType<typeof setTimeout> | null = null;
let activeBackfillStopped = true;

/**
 * Start the one-shot, resumable, off-the-event-loop backfill at gateway boot.
 * Skippable via `PLAYER_ONE_SKIP_OPERATOR_BACKFILL=1` or `{ skip: true }`.
 */
export function startOperatorParticipationBackfill(
  options: {
    skip?: boolean;
    batchSize?: number;
    yieldMs?: number;
  } = {},
): void {
  if (options.skip === true || process.env[SKIP_OPERATOR_BACKFILL_ENV] === "1") {
    return;
  }
  if (!activeBackfillStopped) {
    return;
  }
  try {
    const db = getPlayerOneDb();
    const doneRow = db
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(OPERATOR_BACKFILL_DONE_META_KEY) as { value?: unknown } | undefined;
    if (typeof doneRow?.value === "string" && doneRow.value.trim().length > 0) {
      return;
    }
    // Immediate fast seed strictly from operator webchat (`agent:<id>:aa:<id>`)
    // rows so first paint shows recent webchats before the async transcript
    // catch-up finishes.
    seedOperatorParticipationFromIndex(db);
  } catch (error) {
    log.warn(`operator participation seed failed: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  activeBackfillStopped = false;
  const yieldMs = Math.max(0, options.yieldMs ?? DEFAULT_BATCH_YIELD_MS);
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  let totalScanned = 0;
  let totalRecorded = 0;

  const scheduleNext = () => {
    if (activeBackfillStopped) {
      return;
    }
    activeBackfillTimer = setTimeout(() => {
      activeBackfillTimer = null;
      if (activeBackfillStopped) {
        return;
      }
      void runOperatorParticipationBackfillBatch({ batchSize })
        .then((result) => {
          totalScanned += result.scanned;
          totalRecorded += result.recorded;
          if (result.done) {
            activeBackfillStopped = true;
            log.info(`operator participation backfill complete: scanned=${totalScanned} recorded=${totalRecorded}`);
            return;
          }
          scheduleNext();
        })
        .catch((error: unknown) => {
          activeBackfillStopped = true;
          log.warn(
            `operator participation backfill stopped on error: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }, yieldMs);
    activeBackfillTimer.unref?.();
  };

  scheduleNext();
}

export function stopOperatorParticipationBackfill(): void {
  activeBackfillStopped = true;
  if (activeBackfillTimer) {
    clearTimeout(activeBackfillTimer);
    activeBackfillTimer = null;
  }
}
