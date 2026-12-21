import fs from "node:fs";
import path from "node:path";
import { deriveSessionTotalTokens, hasNonzeroUsage, normalizeUsage } from "../agents/usage.js";
import { LEGACY_TRANSCRIPT_KEYS, LEGACY_TRANSCRIPT_ONLY_PROVIDER } from "../canon/legacy-names.js";
import { relativeWithin } from "../canon/paths.js";
import { resolvePlayerOneConfigHome } from "../canon/paths.js";
import {
  formatSessionArchiveTimestamp,
  parseSessionArchiveTimestamp,
  type SessionArchiveReason,
  resolveSessionFilePath,
  resolveSessionTranscriptPath,
  resolveSessionTranscriptPathInDir,
} from "../config/sessions.js";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import { redactRunNoticeMessage } from "../run-notice/redact.js";
import { readClientMessageId } from "../sessions/client-message-id.js";
import { hasInterSessionUserProvenance, normalizeInputProvenance } from "../sessions/input-provenance.js";
import { isAssistantMessageHidden } from "../sessions/message-display.js";
import { type ModelInitiatedBy, modelSwitchActorSuffix, readModelInitiatedBy } from "../sessions/model-initiated-by.js";
import { readReplyToMessageFlag } from "../sessions/reply-to-message.js";
import { normalizeSystemEntryMeta } from "../sessions/system-entry.js";
import { openTranscriptSync, readTranscriptFile, readTranscriptFileSync } from "../sessions/transcript-file.js";
import { invalidateSessionTranscriptMutation } from "../sessions/transcript-mutations.js";
import {
  readDisplayedMidTurnText,
  readMidTurnClientMessageId,
  readMidTurnInputProvenance,
  readMidTurnReplyToMessageFlag,
  readMidTurnUiResponse,
  readMidTurnTeamChatRecord,
} from "../sessions/transcript-records.js";
import { stripReasoningTagsFromText } from "../shared/text/reasoning-tags.js";
import { previewTextWithoutForgedMarkers } from "../ui-cards/compose.js";
import { readUiResponseStamp } from "../ui-cards/stamp.js";
import { stripInlineDirectiveTagsForDisplay } from "../utils/directive-tags.js";
import { hasToolCall } from "../utils/transcript-tools.js";
import { readAudioSaySpokenText } from "../voice/audio-say-spoken.js";
import { stripEnvelope } from "./chat-sanitize.js";
import { transcriptCandidateOnDisk } from "./session-archive.fs.js";
import {
  beginSessionDirMutation,
  commitSessionDirMutation,
  getSessionDirInventory,
  invalidateSessionDirInventory,
} from "./session-dir-inventory-cache.js";
import type { SessionPreviewItem } from "./session-utils.types.js";

type SessionTitleFields = {
  firstUserMessage: string | null;
  lastMessagePreview: string | null;
};

type SessionTitleFieldsCacheEntry = SessionTitleFields & {
  mtimeMs: number;
  size: number;
};

const sessionTitleFieldsCache = new Map<string, SessionTitleFieldsCacheEntry>();
const MAX_SESSION_TITLE_FIELDS_CACHE_ENTRIES = 5000;

function readSessionTitleFieldsCacheKey(filePath: string, opts?: { includeInterSession?: boolean }) {
  const includeInterSession = opts?.includeInterSession === true ? "1" : "0";
  return `${filePath}\t${includeInterSession}`;
}

function getCachedSessionTitleFields(cacheKey: string, stat: fs.Stats): SessionTitleFields | null {
  const cached = sessionTitleFieldsCache.get(cacheKey);
  if (!cached) {
    return null;
  }
  if (cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
    sessionTitleFieldsCache.delete(cacheKey);
    return null;
  }
  // LRU bump
  sessionTitleFieldsCache.delete(cacheKey);
  sessionTitleFieldsCache.set(cacheKey, cached);
  return {
    firstUserMessage: cached.firstUserMessage,
    lastMessagePreview: cached.lastMessagePreview,
  };
}

function setCachedSessionTitleFields(cacheKey: string, stat: fs.Stats, value: SessionTitleFields) {
  sessionTitleFieldsCache.set(cacheKey, {
    ...value,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  });
  while (sessionTitleFieldsCache.size > MAX_SESSION_TITLE_FIELDS_CACHE_ENTRIES) {
    const oldestKey = sessionTitleFieldsCache.keys().next().value;
    if (typeof oldestKey !== "string" || !oldestKey) {
      break;
    }
    sessionTitleFieldsCache.delete(oldestKey);
  }
}

export function attachPlayerOneTranscriptMeta(message: unknown, meta: Record<string, unknown>): unknown {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return message;
  }
  const record = message as Record<string, unknown>;
  const existing =
    record.__playerOne && typeof record.__playerOne === "object" && !Array.isArray(record.__playerOne)
      ? (record.__playerOne as Record<string, unknown>)
      : {};
  const clientMessageId = readClientMessageId(record);
  const replyToMessage = readReplyToMessageFlag(record);
  const uiResponse = readUiResponseStamp(record);
  const projected = { ...record };
  delete projected.clientMessageId;
  delete projected.replyToMessage;
  delete projected.uiResponse;
  return {
    ...projected,
    __playerOne: {
      ...existing,
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(replyToMessage ? { replyToMessage: true } : {}),
      ...(uiResponse ? { uiResponse } : {}),
      ...meta,
    },
  };
}

/**
 * Read the model marker off a transcript record, if it is one. Two record
 * types mark the session's model: native `model_change` records and the
 * embedded runner's `model-snapshot` custom records.
 */
function readModelMarker(parsed: Record<string, unknown>): {
  provider?: string;
  modelId?: string;
  credentialType?: string;
  accountKind?: "api" | "subscription" | "included";
  initiatedBy?: ModelInitiatedBy;
} | null {
  const readAccountKind = (raw: unknown): "api" | "subscription" | "included" | undefined =>
    raw === "api" || raw === "subscription" || raw === "included" ? raw : undefined;
  if (parsed?.type === "model_change") {
    return {
      provider: typeof parsed.provider === "string" ? parsed.provider : undefined,
      modelId: typeof parsed.modelId === "string" ? parsed.modelId : undefined,
      credentialType: typeof parsed.credentialType === "string" ? parsed.credentialType : undefined,
      accountKind: readAccountKind(parsed.accountKind),
    };
  }
  if (parsed?.type === "custom" && parsed.customType === "model-snapshot") {
    const data =
      parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
        ? (parsed.data as Record<string, unknown>)
        : undefined;
    if (data) {
      return {
        provider: typeof data.provider === "string" ? data.provider : undefined,
        modelId: typeof data.modelId === "string" ? data.modelId : undefined,
        credentialType: typeof data.credentialType === "string" ? data.credentialType : undefined,
        accountKind: readAccountKind(data.accountKind),
        // Only the runner's snapshot carries an actor; pi-native records never
        // do, and neither do snapshots written before #331.
        initiatedBy: readModelInitiatedBy(data.initiatedBy),
      };
    }
  }
  return null;
}

/**
 * Read the thinking-level marker off a transcript record, if it is one. Two
 * record types mark the session's effort level: pi's native
 * `thinking_level_change` records (interactive sessions) and the embedded
 * runner's `thinking-snapshot` custom records (written at run time, covering
 * every writer — picker/sessions.patch, /think, sessionOverrides).
 */
function readThinkingMarker(parsed: Record<string, unknown>): string | null {
  if (parsed?.type === "thinking_level_change" && typeof parsed.thinkingLevel === "string") {
    return parsed.thinkingLevel;
  }
  if (parsed?.type === "custom" && parsed.customType === "thinking-snapshot") {
    const data =
      parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
        ? (parsed.data as Record<string, unknown>)
        : undefined;
    if (data && typeof data.thinkingLevel === "string") {
      return data.thinkingLevel;
    }
  }
  return null;
}

/**
 * Divider text for a model switch. Carries the effective effort level when
 * known so the one squiggle tells the whole story ("Switched to X · effort
 * high") — the runtime's indexed reader emits the exact same text; keep them
 * in lockstep.
 */
function modelSwitchText(
  label: string | undefined,
  thinkingLevel?: string | null,
  initiatedBy?: ModelInitiatedBy,
): string {
  const base = `Switched to ${label}`;
  const withEffort = thinkingLevel ? `${base} · effort ${thinkingLevel}` : base;
  return `${withEffort}${modelSwitchActorSuffix(initiatedBy)}`;
}

// Yield to the event loop every N parsed lines in the async reader, so a large
// transcript never holds the single-threaded runtime loop for its whole parse.
const TRANSCRIPT_PARSE_YIELD_EVERY = 1000;
interface TranscriptParseState {
  messages: unknown[];
  messageSeq: number;
  sawConversation: boolean;
  lastModelMarker: {
    provider?: string;
    modelId?: string;
    credentialType?: string;
    accountKind?: "api" | "subscription" | "included";
  } | null;
  lastThinkingMarker: string | null;
}

function newTranscriptParseState(): TranscriptParseState {
  return {
    messages: [],
    messageSeq: 0,
    sawConversation: false,
    lastModelMarker: null,
    lastThinkingMarker: null,
  };
}

/** Resolve the first existing transcript candidate path, or undefined. */
export function resolveExistingSessionTranscriptPath(
  sessionId: string,
  storePath: string | undefined,
  sessionFile?: string,
  agentId?: string,
): string | undefined {
  const candidates = resolveSessionTranscriptCandidates(sessionId, storePath, sessionFile, agentId);
  return candidates.find((p) => fs.existsSync(p));
}

/**
 * Parse one transcript JSONL line into the accumulating state, surfacing
 * messages, compaction dividers, and model-change dividers exactly as the
 * reader has always done. Shared by the sync and async readers so their output
 * stays byte-for-byte identical. The caller wraps this in try/catch to skip
 * malformed lines.
 */
function processTranscriptLine(line: string, st: TranscriptParseState): void {
  const parsed = JSON.parse(line);
  if (parsed?.message) {
    st.sawConversation = true;
    st.messageSeq += 1;
    // Surface a system entry (errors, limits, restarts, notices) under
    // __playerOne.kind so the UI can render it as a system notice rather than
    // a normal user bubble. See sessions/system-entry.ts. A row an older build
    // wrote carries the metadata under the old key.
    const message = parsed.message as Record<string, unknown>;
    const systemMeta = normalizeSystemEntryMeta(message.playerOneSystem ?? message[LEGACY_TRANSCRIPT_KEYS.system]);
    st.messages.push(
      attachPlayerOneTranscriptMeta(parsed.message, {
        ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
        seq: st.messageSeq,
        ...(systemMeta ? { kind: "system", system: systemMeta } : {}),
      }),
    );
    return;
  }

  const midTurnDisplayText = parsed.type === "custom_message" ? readDisplayedMidTurnText(parsed) : null;
  if (midTurnDisplayText) {
    st.sawConversation = true;
    st.messageSeq += 1;
    const rawTimestamp = (parsed as Record<string, unknown>).timestamp;
    const clientMessageId = readMidTurnClientMessageId(parsed);
    const replyToMessage = readMidTurnReplyToMessageFlag(parsed);
    const inputProvenance = readMidTurnInputProvenance(parsed);
    const uiResponse = readMidTurnUiResponse(parsed);
    const teamChat = readMidTurnTeamChatRecord(parsed);
    const timestamp =
      typeof rawTimestamp === "number"
        ? rawTimestamp
        : typeof rawTimestamp === "string" && Number.isFinite(Date.parse(rawTimestamp))
          ? Date.parse(rawTimestamp)
          : Date.now();
    st.messages.push({
      role: "user",
      content: midTurnDisplayText,
      timestamp,
      ...(inputProvenance ? { provenance: inputProvenance } : {}),
      ...(teamChat ? { teamChat } : {}),
      __playerOne: {
        id: typeof parsed.id === "string" ? parsed.id : undefined,
        seq: st.messageSeq,
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(replyToMessage ? { replyToMessage: true } : {}),
        ...(uiResponse ? { uiResponse } : {}),
      },
    });
    return;
  }

  // Compaction entries are not "message" records, but they're useful context for debugging.
  // Emit a lightweight synthetic message that the Web UI can render as a divider.
  if (parsed?.type === "compaction") {
    const ts = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : Number.NaN;
    const timestamp = Number.isFinite(ts) ? ts : Date.now();
    st.messageSeq += 1;
    st.messages.push({
      role: "system",
      content: [{ type: "text", text: "Compaction" }],
      timestamp,
      __playerOne: {
        kind: "compaction",
        id: typeof parsed.id === "string" ? parsed.id : undefined,
        seq: st.messageSeq,
      },
    });
    return;
  }

  // Model switches mid-conversation surface as a "Switched to <model>"
  // divider. Two record types mark the session's model: native
  // `model_change` records and the runner's `model-snapshot` custom records
  // (the latter cover every switch path -- picker/sessions.patch, /model,
  // sticky fallback promotion). Track the last seen marker and emit a
  // divider only on an actual change after conversation has begun, so the
  // session's initial model (and duplicate markers) stay invisible.
  //
  // Numbering: every marker RECORD consumes one seq slot, whether or not a
  // divider is emitted -- the same basis as the paged byte-offset index
  // and transcript mutation resolvers, all via the shared classifier in
  // sessions/transcript-records.ts. The UI sends these seqs back to
  // chat.fork/rewind/deleteMessage, so a
  // suppressed or display-folded marker must keep its slot: only the emitted
  // ITEM folds away, never the number.
  const isModelMarkerRecord =
    parsed?.type === "model_change" || (parsed?.type === "custom" && parsed.customType === "model-snapshot");
  if (isModelMarkerRecord) {
    st.messageSeq += 1;
    const marker = readModelMarker(parsed);
    if (!marker) {
      return;
    }
    const isSwitch =
      st.sawConversation &&
      st.lastModelMarker !== null &&
      (st.lastModelMarker.provider !== marker.provider || st.lastModelMarker.modelId !== marker.modelId);
    st.lastModelMarker = marker;
    if (isSwitch && (marker.modelId || marker.provider)) {
      const ts = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : Number.NaN;
      const timestamp = Number.isFinite(ts) ? ts : Date.now();
      // A model change and an effort change written back-to-back (no
      // conversation between) are ONE event to the reader: fold the pending
      // effort divider into this model divider — it carries the level, so a
      // second squiggle would just duplicate it. Display-only: the folded
      // divider's record keeps its seq slot.
      const prev = st.messages[st.messages.length - 1] as
        | { __playerOne?: { kind?: string; thinkingLevel?: string } }
        | undefined;
      if (prev?.__playerOne?.kind === "thinking_level_change") {
        st.messages.pop();
      }
      st.messages.push({
        role: "system",
        content: [
          {
            type: "text",
            text: modelSwitchText(marker.modelId ?? marker.provider, st.lastThinkingMarker, marker.initiatedBy),
          },
        ],
        timestamp,
        __playerOne: {
          kind: "model_change",
          id: typeof parsed.id === "string" ? parsed.id : undefined,
          seq: st.messageSeq,
          ...(marker.provider ? { provider: marker.provider } : {}),
          ...(marker.modelId ? { modelId: marker.modelId } : {}),
          ...(marker.credentialType ? { credentialType: marker.credentialType } : {}),
          ...(marker.accountKind ? { accountKind: marker.accountKind } : {}),
          ...(marker.initiatedBy ? { initiatedBy: marker.initiatedBy } : {}),
          // The effective effort level at the switch point, so the divider
          // can read "Switched to X · effort high". Null for transcripts
          // predating thinking markers.
          ...(st.lastThinkingMarker ? { thinkingLevel: st.lastThinkingMarker } : {}),
        },
      });
    }
    return;
  }

  // Effort switches mid-conversation surface the same way as model switches:
  // track the last thinking marker and emit a divider only on an actual
  // change after conversation has begun (the initial level and duplicate
  // snapshots stay invisible). The record is written at RUN time, so the
  // divider lands at the point the new level took effect — the composer chip
  // covers the pending interim. Same numbering rule as model markers above:
  // the record always consumes one seq slot.
  const isThinkingMarkerRecord =
    parsed?.type === "thinking_level_change" ||
    (parsed?.type === "custom" && parsed.customType === "thinking-snapshot");
  if (isThinkingMarkerRecord) {
    st.messageSeq += 1;
    const thinkingMarker = readThinkingMarker(parsed);
    if (thinkingMarker === null) {
      return;
    }
    const isSwitch = st.sawConversation && st.lastThinkingMarker !== null && st.lastThinkingMarker !== thinkingMarker;
    st.lastThinkingMarker = thinkingMarker;
    if (isSwitch) {
      // Simultaneous-change fold, other order: the runner writes the model
      // snapshot first, then the thinking snapshot. If the previous emitted
      // item is a model divider (nothing between), update its level in place
      // instead of adding a second squiggle for the same event.
      const prev = st.messages[st.messages.length - 1] as
        | {
            content?: Array<{ type?: string; text?: string }>;
            __playerOne?: { kind?: string; provider?: string; modelId?: string } & Record<string, unknown>;
          }
        | undefined;
      if (prev?.__playerOne?.kind === "model_change") {
        prev.__playerOne.thinkingLevel = thinkingMarker;
        const label = prev.__playerOne.modelId ?? prev.__playerOne.provider;
        if (prev.content?.[0]?.type === "text") {
          prev.content[0].text = modelSwitchText(label, thinkingMarker);
        }
        return;
      }
      const ts = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : Number.NaN;
      const timestamp = Number.isFinite(ts) ? ts : Date.now();
      st.messages.push({
        role: "system",
        content: [{ type: "text", text: `Effort → ${thinkingMarker}` }],
        timestamp,
        __playerOne: {
          kind: "thinking_level_change",
          id: typeof parsed.id === "string" ? parsed.id : undefined,
          seq: st.messageSeq,
          thinkingLevel: thinkingMarker,
        },
      });
    }
  }
}

export function readSessionMessages(sessionId: string, storePath: string | undefined, sessionFile?: string): unknown[] {
  const filePath = resolveExistingSessionTranscriptPath(sessionId, storePath, sessionFile);
  if (!filePath) {
    return [];
  }

  const lines = readTranscriptFileSync(filePath).split(/\r?\n/);
  const st = newTranscriptParseState();
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    try {
      processTranscriptLine(line, st);
    } catch {
      // ignore bad lines
    }
  }
  return st.messages.map(redactRunNoticeMessage);
}

/**
 * Async, cooperatively-yielding variant of {@link readSessionMessages}. Reads
 * the transcript with async I/O and yields to the event loop every
 * TRANSCRIPT_PARSE_YIELD_EVERY parsed lines, so opening a large chat never
 * freezes the single-threaded runtime (the chat.history hot path). Output is
 * identical to the sync reader.
 */
export async function readSessionMessagesAsync(
  sessionId: string,
  storePath: string | undefined,
  sessionFile?: string,
): Promise<unknown[]> {
  const filePath = resolveExistingSessionTranscriptPath(sessionId, storePath, sessionFile);
  if (!filePath) {
    return [];
  }

  const content = await readTranscriptFile(filePath);
  const lines = content.split(/\r?\n/);
  const st = newTranscriptParseState();
  let sinceYield = 0;
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    try {
      processTranscriptLine(line, st);
    } catch {
      // ignore bad lines
    }
    sinceYield += 1;
    if (sinceYield >= TRANSCRIPT_PARSE_YIELD_EVERY) {
      sinceYield = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return st.messages.map(redactRunNoticeMessage);
}

export function resolveSessionTranscriptCandidates(
  sessionId: string,
  storePath: string | undefined,
  sessionFile?: string,
  agentId?: string,
): string[] {
  const candidates: string[] = [];
  const sessionFileState = classifySessionTranscriptCandidate(sessionId, sessionFile);
  const pushCandidate = (resolve: () => string): void => {
    try {
      candidates.push(resolve());
    } catch {
      // Ignore invalid paths/IDs and keep scanning other safe candidates.
    }
  };

  if (storePath) {
    const sessionsDir = path.dirname(storePath);
    if (sessionFile && sessionFileState !== "stale") {
      pushCandidate(() => resolveSessionFilePath(sessionId, { sessionFile }, { sessionsDir, agentId }));
    }
    pushCandidate(() => resolveSessionTranscriptPathInDir(sessionId, sessionsDir));
    if (sessionFile && sessionFileState === "stale") {
      pushCandidate(() => resolveSessionFilePath(sessionId, { sessionFile }, { sessionsDir, agentId }));
    }
  } else if (sessionFile) {
    if (agentId) {
      if (sessionFileState !== "stale") {
        pushCandidate(() => resolveSessionFilePath(sessionId, { sessionFile }, { agentId }));
      }
    } else {
      const trimmed = sessionFile.trim();
      if (trimmed) {
        candidates.push(path.resolve(trimmed));
      }
    }
  }

  if (agentId) {
    pushCandidate(() => resolveSessionTranscriptPath(sessionId, agentId));
    if (sessionFile && sessionFileState === "stale") {
      pushCandidate(() => resolveSessionFilePath(sessionId, { sessionFile }, { agentId }));
    }
  }

  const legacyDir = path.join(resolvePlayerOneConfigHome(), "sessions");
  pushCandidate(() => resolveSessionTranscriptPathInDir(sessionId, legacyDir));

  return Array.from(new Set(candidates));
}

export type ArchiveFileReason = SessionArchiveReason;

function classifySessionTranscriptCandidate(sessionId: string, sessionFile?: string): "current" | "stale" | "custom" {
  const transcriptSessionId = extractGeneratedTranscriptSessionId(sessionFile);
  if (!transcriptSessionId) {
    return "custom";
  }
  return transcriptSessionId === sessionId ? "current" : "stale";
}

function extractGeneratedTranscriptSessionId(sessionFile?: string): string | undefined {
  const trimmed = sessionFile?.trim();
  if (!trimmed) {
    return undefined;
  }
  const base = path.basename(trimmed);
  if (!base.endsWith(".jsonl")) {
    return undefined;
  }
  const withoutExt = base.slice(0, -".jsonl".length);
  const topicIndex = withoutExt.indexOf("-topic-");
  if (topicIndex > 0) {
    const topicSessionId = withoutExt.slice(0, topicIndex);
    return looksLikeGeneratedSessionId(topicSessionId) ? topicSessionId : undefined;
  }
  const forkMatch = withoutExt.match(/^(\d{4}-\d{2}-\d{2}T[\w-]+(?:Z|[+-]\d{2}(?:-\d{2})?)?)_(.+)$/);
  if (forkMatch?.[2]) {
    return looksLikeGeneratedSessionId(forkMatch[2]) ? forkMatch[2] : undefined;
  }
  if (looksLikeGeneratedSessionId(withoutExt)) {
    return withoutExt;
  }
  return undefined;
}

function looksLikeGeneratedSessionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function canonicalizePathForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function archiveFileOnDisk(filePath: string, reason: ArchiveFileReason): string {
  const ts = formatSessionArchiveTimestamp();
  const archived = `${filePath}.${reason}.${ts}`;
  const directory = path.dirname(filePath);
  const oldName = path.basename(filePath);
  const mutation = beginSessionDirMutation(directory);
  const kind = mutation?.entry.entryKind.get(oldName) ?? "file";
  fs.renameSync(filePath, archived);
  commitSessionDirMutation(mutation, {
    removed: [oldName],
    added: [{ name: path.basename(archived), kind }],
  });
  invalidateSessionTranscriptMutation({ path: filePath, reason: "replace" });
  return archived;
}

/**
 * Archives all transcript files for a given session.
 * Best-effort: silently skips files that don't exist or fail to rename.
 */
export function archiveSessionTranscripts(opts: {
  sessionId: string;
  storePath: string | undefined;
  sessionFile?: string;
  agentId?: string;
  reason: "reset" | "deleted";
  /**
   * When true, only archive files resolved under the session store directory.
   * This prevents maintenance operations from mutating paths outside the agent sessions dir.
   */
  restrictToStoreDir?: boolean;
}): string[] {
  const archived: string[] = [];
  const storeDir =
    opts.restrictToStoreDir && opts.storePath ? canonicalizePathForComparison(path.dirname(opts.storePath)) : null;
  for (const candidate of resolveSessionTranscriptCandidates(
    opts.sessionId,
    opts.storePath,
    opts.sessionFile,
    opts.agentId,
  )) {
    const candidatePath = transcriptCandidateOnDisk(candidate);
    if (storeDir) {
      // `storeDir` is the configured store's directory; the candidates include
      // resolver-derived ones (`<configHome>/sessions`, the agent transcripts
      // dir). Raw, a spelling mismatch silently skipped the transcript.
      // `!relative` keeps the old strictly-inside rule.
      if (!relativeWithin(storeDir, candidatePath)) {
        continue;
      }
    }
    if (!fs.existsSync(candidatePath)) {
      continue;
    }
    try {
      archived.push(archiveFileOnDisk(candidatePath, opts.reason));
    } catch {
      // Best-effort.
    }
  }
  return archived;
}

/**
 * Restore the newest legacy `.deleted.*` archive to its live JSONL name.
 * Returns the archive path that was renamed, or undefined when the live file
 * already exists / no matching archive remains.
 */
export function restoreDeletedSessionTranscript(opts: {
  sessionId: string;
  storePath: string | undefined;
  sessionFile?: string;
  agentId?: string;
}): string | undefined {
  for (const candidate of resolveSessionTranscriptCandidates(
    opts.sessionId,
    opts.storePath,
    opts.sessionFile,
    opts.agentId,
  )) {
    const candidatePath = transcriptCandidateOnDisk(candidate);
    if (fs.existsSync(candidatePath)) {
      return undefined;
    }
    const directory = path.dirname(candidatePath);
    const baseName = path.basename(candidatePath);
    const prefix = `${baseName}.deleted.`;
    let archives: string[];
    try {
      const inventory = getSessionDirInventory(directory);
      archives = (inventory.namesByCandidateBase.get(baseName) ?? [])
        .filter((name) => inventory.entryKind.get(name) === "file" && name.startsWith(prefix))
        .toSorted((a, b) => b.localeCompare(a));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    const newest = archives[0];
    if (!newest) {
      continue;
    }
    const archivePath = path.join(directory, newest);
    const mutation = beginSessionDirMutation(directory);
    fs.renameSync(archivePath, candidatePath);
    commitSessionDirMutation(mutation, {
      removed: [newest],
      added: [{ name: baseName, kind: "file" }],
    });
    invalidateSessionTranscriptMutation({ path: candidatePath, reason: "replace" });
    return archivePath;
  }
  return undefined;
}

export type ExactDeletedSessionTranscriptRestore = Readonly<{
  archivePath: string;
  livePath: string;
}>;

/**
 * Restore one already-proven `.deleted.*` transcript without overwriting a
 * concurrently-created live transcript. The expected archive must resolve to
 * one of the canonical transcript candidates for this exact session.
 */
export function restoreExactDeletedSessionTranscript(opts: {
  sessionId: string;
  storePath: string;
  sessionFile?: string;
  agentId?: string;
  archivePath: string;
}): ExactDeletedSessionTranscriptRestore {
  const archivePath = path.resolve(opts.archivePath);
  const archiveStat = fs.lstatSync(archivePath);
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink()) {
    throw new Error("deleted_archive_is_not_a_regular_file");
  }
  const livePaths = resolveSessionTranscriptCandidates(opts.sessionId, opts.storePath, opts.sessionFile, opts.agentId)
    .map((candidatePath) => path.resolve(candidatePath))
    .filter((candidatePath) => {
      if (path.dirname(candidatePath) !== path.dirname(archivePath)) {
        return false;
      }
      const archiveName = path.basename(archivePath);
      const liveName = path.basename(candidatePath);
      return (
        archiveName.startsWith(`${liveName}.deleted.`) && parseSessionArchiveTimestamp(archiveName, "deleted") !== null
      );
    });
  const uniqueLivePaths = [...new Set(livePaths)];
  if (uniqueLivePaths.length !== 1) {
    throw new Error("deleted_archive_does_not_match_exact_session_candidate");
  }
  const livePath = uniqueLivePaths[0];

  const directory = path.dirname(livePath);
  const mutation = beginSessionDirMutation(directory);
  // linkSync is deliberately used instead of renameSync. It fails with EEXIST
  // rather than replacing a live transcript created by another process after
  // our proof was captured. Both paths are in the same directory, so a hard
  // link is supported whenever this recovery can be completed safely.
  fs.linkSync(archivePath, livePath);
  let unlinked = false;
  try {
    fs.unlinkSync(archivePath);
    unlinked = true;
  } finally {
    if (unlinked) {
      commitSessionDirMutation(mutation, {
        removed: [path.basename(archivePath)],
        added: [{ name: path.basename(livePath), kind: "file" }],
      });
    } else {
      invalidateSessionDirInventory(directory);
    }
    // On unlink failure both links remain. The mutation notification ensures
    // readers can see that ambiguity, and a fresh proof blocks the migration.
    invalidateSessionTranscriptMutation({ path: livePath, reason: "replace" });
  }
  return { archivePath, livePath };
}

/** Find the live transcript and every exact reset/deleted archive variant. */
export function listSessionTranscriptVariants(opts: {
  sessionId: string;
  storePath: string | undefined;
  sessionFile?: string;
  agentId?: string;
}): string[] {
  const matches: string[] = [];
  const visited = new Set<string>();
  for (const candidate of resolveSessionTranscriptCandidates(
    opts.sessionId,
    opts.storePath,
    opts.sessionFile,
    opts.agentId,
  )) {
    const candidatePath = transcriptCandidateOnDisk(candidate);
    const directory = path.dirname(candidatePath);
    const baseName = path.basename(candidatePath);
    let candidateNames: readonly string[];
    try {
      const inventory = getSessionDirInventory(directory);
      candidateNames = inventory.namesByCandidateBase.get(baseName) ?? [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    for (const name of candidateNames) {
      const isMatch =
        name === baseName || name.startsWith(`${baseName}.deleted.`) || name.startsWith(`${baseName}.reset.`);
      // A link in a variant's place is the variant's entry: it goes as a link (`unlinkSync` never follows), and the
      // Trash proof, which counts links, then finds nothing left.
      if (!isMatch) {
        continue;
      }
      const filePath = path.resolve(directory, name);
      if (visited.has(filePath)) {
        continue;
      }
      visited.add(filePath);
      matches.push(filePath);
    }
  }
  return matches;
}

/** Permanently remove and verify absence of all known transcript variants. */
export function purgeSessionTranscripts(opts: {
  sessionId: string;
  storePath: string | undefined;
  sessionFile?: string;
  agentId?: string;
}): string[] {
  const purged = listSessionTranscriptVariants(opts);
  for (const filePath of purged) {
    const directory = path.dirname(filePath);
    const mutation = beginSessionDirMutation(directory);
    fs.unlinkSync(filePath);
    commitSessionDirMutation(mutation, { removed: [path.basename(filePath)] });
    invalidateSessionTranscriptMutation({ path: filePath, reason: "replace" });
  }
  const remaining = listSessionTranscriptVariants(opts);
  if (remaining.length > 0) {
    throw new Error(`Transcript purge incomplete: ${remaining.join(", ")}`);
  }
  return purged;
}

export async function cleanupArchivedSessionTranscripts(opts: {
  directories: string[];
  olderThanMs: number;
  reason?: ArchiveFileReason;
  nowMs?: number;
}): Promise<{ removed: number; scanned: number }> {
  if (!Number.isFinite(opts.olderThanMs) || opts.olderThanMs < 0) {
    return { removed: 0, scanned: 0 };
  }
  const now = opts.nowMs ?? Date.now();
  const reason: ArchiveFileReason = opts.reason ?? "deleted";
  const directories = Array.from(new Set(opts.directories.map((dir) => path.resolve(dir))));
  let removed = 0;
  let scanned = 0;

  for (const dir of directories) {
    const entries = await fs.promises.readdir(dir).catch(() => []);
    for (const entry of entries) {
      const timestamp = parseSessionArchiveTimestamp(entry, reason);
      if (timestamp == null) {
        continue;
      }
      scanned += 1;
      if (now - timestamp <= opts.olderThanMs) {
        continue;
      }
      const fullPath = path.join(dir, entry);
      const stat = await fs.promises.stat(fullPath).catch(() => null);
      if (!stat?.isFile()) {
        continue;
      }
      await fs.promises.rm(fullPath).catch(() => undefined);
      removed += 1;
    }
  }

  return { removed, scanned };
}

export function capArrayByJsonBytes<T>(items: T[], maxBytes: number): { items: T[]; bytes: number } {
  if (items.length === 0) {
    return { items, bytes: 2 };
  }
  const parts = items.map((item) => jsonUtf8Bytes(item));
  let bytes = 2 + parts.reduce((a, b) => a + b, 0) + (items.length - 1);
  let start = 0;
  while (bytes > maxBytes && start < items.length - 1) {
    bytes -= parts[start] + 1;
    start += 1;
  }
  const next = start > 0 ? items.slice(start) : items;
  return { items: next, bytes };
}

// Generous enough that a voice session's first real utterance is still found
// after the skipped warm-up directive, readiness reply, skill-load tool result,
// and call-started system entry that precede it.
const MAX_LINES_TO_SCAN = 40;

type TranscriptMessage = {
  role?: string;
  content?: string | Array<{ type: string; text?: string }>;
  provenance?: unknown;
};

/**
 * A typed system entry: a user-role row with internal_system provenance,
 * bookkeeping rather than anything the operator said. The derived title skips
 * one (below); the chat renders no user bubble for one, so no preview may
 * label one as the operator either.
 */
function isInternalSystemEntry(message: { role?: string; provenance?: unknown } | undefined): boolean {
  return message?.role === "user" && normalizeInputProvenance(message.provenance)?.kind === "internal_system";
}

export function readSessionTitleFieldsFromTranscript(
  sessionId: string,
  storePath: string | undefined,
  sessionFile?: string,
  agentId?: string,
  opts?: { includeInterSession?: boolean },
): SessionTitleFields {
  const candidates = resolveSessionTranscriptCandidates(sessionId, storePath, sessionFile, agentId);
  const filePath = candidates.find((p) => fs.existsSync(p));
  if (!filePath) {
    return { firstUserMessage: null, lastMessagePreview: null };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { firstUserMessage: null, lastMessagePreview: null };
  }

  const cacheKey = readSessionTitleFieldsCacheKey(filePath, opts);
  const cached = getCachedSessionTitleFields(cacheKey, stat);
  if (cached) {
    return cached;
  }

  if (stat.size === 0) {
    const empty = { firstUserMessage: null, lastMessagePreview: null };
    setCachedSessionTitleFields(cacheKey, stat, empty);
    return empty;
  }

  let fd: number | null = null;
  try {
    fd = openTranscriptSync(filePath);
    const size = stat.size;

    // Head (first user message)
    let firstUserMessage: string | null = null;
    try {
      const chunk = readTranscriptHeadChunk(fd);
      if (chunk) {
        firstUserMessage = extractFirstUserMessageFromTranscriptChunk(chunk, opts);
      }
    } catch {
      // ignore head read errors
    }

    // Tail (last message preview)
    let lastMessagePreview: string | null = null;
    try {
      lastMessagePreview = readLastMessagePreviewFromOpenTranscript({ fd, size });
    } catch {
      // ignore tail read errors
    }

    const result = { firstUserMessage, lastMessagePreview };
    setCachedSessionTitleFields(cacheKey, stat, result);
    return result;
  } catch {
    return { firstUserMessage: null, lastMessagePreview: null };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function extractTextFromContent(content: TranscriptMessage["content"]): string | null {
  if (typeof content === "string") {
    const normalized = stripInlineDirectiveTagsForDisplay(content).text.trim();
    return normalized || null;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  for (const part of content) {
    if (!part || typeof part.text !== "string") {
      continue;
    }
    if (part.type === "text" || part.type === "output_text" || part.type === "input_text") {
      const normalized = stripInlineDirectiveTagsForDisplay(part.text).text.trim();
      if (normalized) {
        return normalized;
      }
    }
  }
  return null;
}

function readTranscriptHeadChunk(fd: number, maxBytes = 32768): string | null {
  const buf = Buffer.alloc(maxBytes);
  const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
  if (bytesRead <= 0) {
    return null;
  }
  return buf.toString("utf-8", 0, bytesRead);
}

// Runtime-injected synthetic user messages lead with a namespaced bracket
// marker: `[[oc:<kind>]]` (platform-injected, e.g. voice warm-up directives,
// task events, tools-loaded continuations) or `[[e:<kind>]]` (external event
// envelopes). They are not end-user content and must not become a session's
// derived title.
const SYNTHETIC_USER_TEXT_RE = /^\s*\[\[(?:oc|e):/;

function extractFirstUserMessageFromTranscriptChunk(
  chunk: string,
  opts?: { includeInterSession?: boolean },
): string | null {
  const lines = chunk.split(/\r?\n/).slice(0, MAX_LINES_TO_SCAN);
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      const msg = parsed?.message as TranscriptMessage | undefined;
      if (msg?.role !== "user") {
        continue;
      }
      if (opts?.includeInterSession !== true && hasInterSessionUserProvenance(msg)) {
        continue;
      }
      // System entries (call started/ended, errors, notices) are stored as
      // user-role messages with internal_system provenance -- bookkeeping,
      // not user input.
      if (normalizeInputProvenance(msg.provenance)?.kind === "internal_system") {
        continue;
      }
      const text = extractTextFromContent(msg.content);
      if (text && !SYNTHETIC_USER_TEXT_RE.test(text)) {
        return text;
      }
    } catch {
      // skip malformed lines
    }
  }
  return null;
}

function findExistingTranscriptPath(
  sessionId: string,
  storePath: string | undefined,
  sessionFile?: string,
  agentId?: string,
): string | null {
  const candidates = resolveSessionTranscriptCandidates(sessionId, storePath, sessionFile, agentId);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function withOpenTranscriptFd<T>(filePath: string, read: (fd: number) => T | null): T | null {
  let fd: number | null = null;
  try {
    fd = openTranscriptSync(filePath);
    return read(fd);
  } catch {
    // file read error
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
  return null;
}

export function readFirstUserMessageFromTranscript(
  sessionId: string,
  storePath: string | undefined,
  sessionFile?: string,
  agentId?: string,
  opts?: { includeInterSession?: boolean },
): string | null {
  const filePath = findExistingTranscriptPath(sessionId, storePath, sessionFile, agentId);
  if (!filePath) {
    return null;
  }

  return withOpenTranscriptFd(filePath, (fd) => {
    const chunk = readTranscriptHeadChunk(fd);
    if (!chunk) {
      return null;
    }
    return extractFirstUserMessageFromTranscriptChunk(chunk, opts);
  });
}

const LAST_MSG_MAX_BYTES = 16384;
const LAST_MSG_MAX_LINES = 20;

function readLastMessagePreviewFromOpenTranscript(params: { fd: number; size: number }): string | null {
  const readStart = Math.max(0, params.size - LAST_MSG_MAX_BYTES);
  const readLen = Math.min(params.size, LAST_MSG_MAX_BYTES);
  const buf = Buffer.alloc(readLen);
  fs.readSync(params.fd, buf, 0, readLen, readStart);

  const chunk = buf.toString("utf-8");
  const lines = chunk.split(/\r?\n/).filter((l) => l.trim());
  const tailLines = lines.slice(-LAST_MSG_MAX_LINES);

  for (let i = tailLines.length - 1; i >= 0; i--) {
    const line = tailLines[i];
    try {
      const parsed = JSON.parse(line);
      const msg = parsed?.message as TranscriptMessage | undefined;
      if (isAssistantMessageHidden(msg)) {
        continue;
      }
      if (msg?.role !== "user" && msg?.role !== "assistant") {
        continue;
      }
      // A typed system entry is stored as a user-role message but is
      // bookkeeping, never what the operator said: the chat renders no bubble
      // for it, so the preview must not quote it either (the trailing context,
      // written after the operator's message, would otherwise be the preview).
      if (isInternalSystemEntry(msg)) {
        continue;
      }
      const text = extractTextFromContent(msg.content);
      if (text) {
        // A card's answer marker survives only on the runtime's own stamped answer row (`compose.ts`).
        return previewTextWithoutForgedMarkers(msg, text);
      }
      // A Speak back reply can be only what audio_say spoke (#78).
      const spoken = msg.role === "assistant" ? readAudioSaySpokenText(msg.content) : null;
      if (spoken) {
        return spoken;
      }
    } catch {
      // skip malformed
    }
  }
  return null;
}

export function readLastMessagePreviewFromTranscript(
  sessionId: string,
  storePath: string | undefined,
  sessionFile?: string,
  agentId?: string,
): string | null {
  const filePath = findExistingTranscriptPath(sessionId, storePath, sessionFile, agentId);
  if (!filePath) {
    return null;
  }

  return withOpenTranscriptFd(filePath, (fd) => {
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    if (size === 0) {
      return null;
    }
    return readLastMessagePreviewFromOpenTranscript({ fd, size });
  });
}

export type SessionTranscriptUsageSnapshot = {
  modelProvider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  totalTokensFresh?: boolean;
  costUsd?: number;
};

function extractTranscriptUsageCost(raw: unknown): number | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const cost = (raw as { cost?: unknown }).cost;
  if (!cost || typeof cost !== "object" || Array.isArray(cost)) {
    return undefined;
  }
  const total = (cost as { total?: unknown }).total;
  return typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : undefined;
}

function resolvePositiveUsageNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function extractLatestUsageFromTranscriptChunk(chunk: string): SessionTranscriptUsageSnapshot | null {
  const lines = chunk.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const snapshot: SessionTranscriptUsageSnapshot = {};
  let sawSnapshot = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let sawInputTokens = false;
  let sawOutputTokens = false;
  let sawCacheRead = false;
  let sawCacheWrite = false;
  let costUsdTotal = 0;
  let sawCost = false;

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const message =
        parsed.message && typeof parsed.message === "object" && !Array.isArray(parsed.message)
          ? (parsed.message as Record<string, unknown>)
          : undefined;
      if (!message) {
        continue;
      }
      const role = typeof message.role === "string" ? message.role : undefined;
      if (role && role !== "assistant") {
        continue;
      }
      const usageRaw =
        message.usage && typeof message.usage === "object" && !Array.isArray(message.usage)
          ? message.usage
          : parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
            ? parsed.usage
            : undefined;
      const usage = normalizeUsage(usageRaw);
      const totalTokens = resolvePositiveUsageNumber(deriveSessionTotalTokens({ usage }));
      const costUsd = extractTranscriptUsageCost(usageRaw);
      const modelProvider =
        typeof message.provider === "string"
          ? message.provider.trim()
          : typeof parsed.provider === "string"
            ? parsed.provider.trim()
            : undefined;
      const model =
        typeof message.model === "string"
          ? message.model.trim()
          : typeof parsed.model === "string"
            ? parsed.model.trim()
            : undefined;
      // An older build stamped its mirrors with the old transcript-only provider.
      const isTranscriptOnlyProvider =
        modelProvider === "player-one" || modelProvider === LEGACY_TRANSCRIPT_ONLY_PROVIDER;
      const isDeliveryMirror = isTranscriptOnlyProvider && model === "delivery-mirror";
      const isPlaceholderModel =
        isDeliveryMirror || (isTranscriptOnlyProvider && (model === "acp-runtime" || model === "gateway-injected"));
      const hasMeaningfulUsage =
        hasNonzeroUsage(usage) ||
        typeof totalTokens === "number" ||
        (typeof costUsd === "number" && Number.isFinite(costUsd));
      const hasModelIdentity = Boolean(!isPlaceholderModel && (modelProvider || model));
      if (!hasMeaningfulUsage && !hasModelIdentity) {
        continue;
      }
      if (isDeliveryMirror && !hasMeaningfulUsage) {
        continue;
      }

      sawSnapshot = true;
      if (!isPlaceholderModel) {
        if (model) {
          if (modelProvider) {
            snapshot.modelProvider = modelProvider;
          } else if (model !== snapshot.model) {
            delete snapshot.modelProvider;
          }
          snapshot.model = model;
        } else if (modelProvider) {
          snapshot.modelProvider = modelProvider;
        }
      }
      if (typeof usage?.input === "number" && Number.isFinite(usage.input)) {
        inputTokens += usage.input;
        sawInputTokens = true;
      }
      if (typeof usage?.output === "number" && Number.isFinite(usage.output)) {
        outputTokens += usage.output;
        sawOutputTokens = true;
      }
      if (typeof usage?.cacheRead === "number" && Number.isFinite(usage.cacheRead)) {
        cacheRead += usage.cacheRead;
        sawCacheRead = true;
      }
      if (typeof usage?.cacheWrite === "number" && Number.isFinite(usage.cacheWrite)) {
        cacheWrite += usage.cacheWrite;
        sawCacheWrite = true;
      }
      if (typeof totalTokens === "number") {
        snapshot.totalTokens = totalTokens;
        snapshot.totalTokensFresh = true;
      }
      if (typeof costUsd === "number" && Number.isFinite(costUsd)) {
        costUsdTotal += costUsd;
        sawCost = true;
      }
    } catch {
      // skip malformed lines
    }
  }

  if (!sawSnapshot) {
    return null;
  }
  if (sawInputTokens) {
    snapshot.inputTokens = inputTokens;
  }
  if (sawOutputTokens) {
    snapshot.outputTokens = outputTokens;
  }
  if (sawCacheRead) {
    snapshot.cacheRead = cacheRead;
  }
  if (sawCacheWrite) {
    snapshot.cacheWrite = cacheWrite;
  }
  if (sawCost) {
    snapshot.costUsd = costUsdTotal;
  }
  return snapshot;
}

// The usage extraction SUMS token/cost fields across every assistant line, so
// it cannot be bounded to a tail read without changing values -- it must parse
// the whole transcript. Cache the result per file, validated on mtime + size
// exactly like the session-title-fields cache above: session listings call
// this once per row whose stored usage fields are stale, and without a cache
// each listing re-read the full transcript directory (observed at 237 MB /
// 15.8 s of event-loop blocking on a production tenant, issue #372).
type SessionUsageCacheEntry = {
  mtimeMs: number;
  size: number;
  snapshot: SessionTranscriptUsageSnapshot | null;
};

const sessionUsageCache = new Map<string, SessionUsageCacheEntry>();
const MAX_SESSION_USAGE_CACHE_ENTRIES = 5000;

export function clearSessionUsageCacheForTests() {
  sessionUsageCache.clear();
}

/**
 * How many uncached whole-transcript parses a caller still allows. One listing
 * shares one budget across its rows (`SESSIONS_LIST_USAGE_READS_PER_PAGE`), so
 * the number of transcripts a single call reads is bounded whatever the page.
 */
export type TranscriptReadBudget = { remaining: number };

export function readLatestSessionUsageFromTranscript(
  sessionId: string,
  storePath: string | undefined,
  sessionFile?: string,
  agentId?: string,
  budget?: TranscriptReadBudget,
): SessionTranscriptUsageSnapshot | null {
  const filePath = findExistingTranscriptPath(sessionId, storePath, sessionFile, agentId);
  if (!filePath) {
    return null;
  }

  return withOpenTranscriptFd(filePath, (fd) => {
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) {
      return null;
    }
    const cached = sessionUsageCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      // LRU bump
      sessionUsageCache.delete(filePath);
      sessionUsageCache.set(filePath, cached);
      return cached.snapshot ? { ...cached.snapshot } : null;
    }
    // Spent: answer "unknown" rather than read. Nothing is cached, so a later
    // call with budget left reads this file then.
    if (budget) {
      if (budget.remaining <= 0) {
        return null;
      }
      budget.remaining -= 1;
    }
    const chunk = fs.readFileSync(fd, "utf-8");
    const snapshot = extractLatestUsageFromTranscriptChunk(chunk);
    sessionUsageCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, snapshot });
    while (sessionUsageCache.size > MAX_SESSION_USAGE_CACHE_ENTRIES) {
      const oldestKey = sessionUsageCache.keys().next().value;
      if (typeof oldestKey !== "string" || !oldestKey) {
        break;
      }
      sessionUsageCache.delete(oldestKey);
    }
    return snapshot ? { ...snapshot } : null;
  });
}

const PREVIEW_READ_SIZES = [64 * 1024, 256 * 1024, 1024 * 1024];
const PREVIEW_MAX_LINES = 200;
// How many recent messages to scan before filtering down to conversational
// items. We drop tool calls and reasoning, so a chat that ends on a long tool
// run needs us to look well past the handful of items we actually show.
const PREVIEW_SCAN_MESSAGES = 60;

type TranscriptContentEntry = {
  type?: string;
  text?: string;
  name?: string;
};

type TranscriptPreviewMessage = {
  role?: string;
  content?: string | TranscriptContentEntry[];
  text?: string;
  toolName?: string;
  tool_name?: string;
  provenance?: unknown;
};

function normalizeRole(role: string | undefined, isTool: boolean): SessionPreviewItem["role"] {
  if (isTool) {
    return "tool";
  }
  switch ((role ?? "").toLowerCase()) {
    case "user":
      return "user";
    case "assistant":
      return "assistant";
    case "system":
      return "system";
    // Tool turns wear several role spellings in the transcript -- crucially
    // "toolResult" (the role our tool outputs carry, with the output sitting in
    // a plain text block). Normalise them all so the preview can drop them.
    case "tool":
    case "toolresult":
    case "tool_result":
    case "toolcall":
    case "tool_call":
      return "tool";
    default:
      return "other";
  }
}

function truncatePreviewText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 3) {
    return text.slice(0, maxChars);
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

function extractPreviewText(message: TranscriptPreviewMessage): string | null {
  let raw: string | null = null;
  if (typeof message.content === "string") {
    raw = stripInlineDirectiveTagsForDisplay(message.content).text;
  } else if (Array.isArray(message.content)) {
    const parts = message.content
      .filter((entry) => {
        // Only genuine text blocks. Skip thinking / toolCall / toolResult and any
        // other block type even when it carries a stray `text` field -- their
        // content (reasoning, tool output) must never reach a preview.
        const type = typeof entry?.type === "string" ? entry.type.trim().toLowerCase() : "";
        return (type === "" || type === "text") && typeof entry?.text === "string";
      })
      .map((entry) => stripInlineDirectiveTagsForDisplay(entry.text as string).text)
      .filter((text) => text.trim().length > 0);
    if (parts.length > 0) {
      raw = parts.join("\n");
    }
  } else if (typeof message.text === "string") {
    raw = stripInlineDirectiveTagsForDisplay(message.text).text;
  }
  if (raw === null) {
    return null;
  }
  // Drop inline reasoning (<think>...</think>, <thinking>, <final> tags) so the
  // model's private chain-of-thought never reaches a preview. A message that was
  // pure reasoning collapses to empty here and is then skipped by the caller.
  const cleaned = previewTextWithoutForgedMarkers(message, stripReasoningTagsFromText(raw).trim());
  return cleaned ? cleaned : null;
}

function isToolCall(message: TranscriptPreviewMessage): boolean {
  return hasToolCall(message as Record<string, unknown>);
}

// Block types that are agent plumbing, not media. A preview may summarise
// genuine media ([image]/[audio]/...), but these must never surface as
// "[thinking]" / "[tool_result]" pseudo-content.
const NON_MEDIA_PREVIEW_TYPES = new Set([
  "text",
  "toolcall",
  "tool_call",
  "tool_use",
  "tool_result",
  "tool_result_error",
  "thinking",
  "reasoning",
  "redacted_thinking",
  "thought",
  "antthinking",
]);

function extractMediaSummary(message: TranscriptPreviewMessage): string | null {
  if (!Array.isArray(message.content)) {
    return null;
  }
  for (const entry of message.content) {
    const raw = typeof entry?.type === "string" ? entry.type.trim().toLowerCase() : "";
    if (!raw || NON_MEDIA_PREVIEW_TYPES.has(raw)) {
      continue;
    }
    return `[${raw}]`;
  }
  return null;
}

function buildPreviewItems(
  messages: TranscriptPreviewMessage[],
  maxItems: number,
  maxChars: number,
): SessionPreviewItem[] {
  const items: SessionPreviewItem[] = [];
  for (const message of messages) {
    // Typed system entries are not conversation (see isInternalSystemEntry).
    if (isInternalSystemEntry(message)) {
      continue;
    }
    // Label by the message's true role, not "tool": an assistant turn that also
    // fired a tool is still the assistant talking, and its prose stays below.
    const role = normalizeRole(message.role, /* isTool */ false);

    // Human-facing prose only -- text blocks with reasoning tags already removed.
    const text = extractPreviewText(message);

    if (!text) {
      // No prose. Tool calls, tool results and reasoning are agent plumbing, not
      // conversation: drop them entirely rather than show "call <tool>" noise.
      if (isToolCall(message) || role === "tool") {
        continue;
      }
      // A genuine media-only turn ([image]/[audio]/...) is real context -- keep it.
      const media = extractMediaSummary(message);
      if (!media) {
        continue;
      }
      items.push({ role, text: media });
      continue;
    }

    // A tool-role message that carried text is still tool plumbing -- skip it.
    if (role === "tool") {
      continue;
    }

    let trimmed = text;
    if (role === "user") {
      trimmed = stripEnvelope(trimmed).trim();
    }
    trimmed = truncatePreviewText(trimmed, maxChars);
    if (!trimmed) {
      continue;
    }
    items.push({ role, text: trimmed });
  }

  if (items.length <= maxItems) {
    return items;
  }
  return items.slice(-maxItems);
}

function readRecentMessagesFromTranscript(
  filePath: string,
  maxMessages: number,
  readBytes: number,
): TranscriptPreviewMessage[] {
  let fd: number | null = null;
  try {
    fd = openTranscriptSync(filePath);
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    if (size === 0) {
      return [];
    }

    const readStart = Math.max(0, size - readBytes);
    const readLen = Math.min(size, readBytes);
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, readStart);

    const chunk = buf.toString("utf-8");
    const lines = chunk.split(/\r?\n/).filter((l) => l.trim());
    const tailLines = lines.slice(-PREVIEW_MAX_LINES);

    const collected: TranscriptPreviewMessage[] = [];
    for (let i = tailLines.length - 1; i >= 0; i--) {
      const line = tailLines[i];
      try {
        const parsed = JSON.parse(line);
        const msg = parsed?.message as TranscriptPreviewMessage | undefined;
        if (msg && typeof msg === "object") {
          collected.push(msg);
          if (collected.length >= maxMessages) {
            break;
          }
        }
      } catch {
        // skip malformed lines
      }
    }
    return collected.toReversed();
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
}

export function readSessionPreviewItemsFromTranscript(
  sessionId: string,
  storePath: string | undefined,
  sessionFile: string | undefined,
  agentId: string | undefined,
  maxItems: number,
  maxChars: number,
): SessionPreviewItem[] {
  const candidates = resolveSessionTranscriptCandidates(sessionId, storePath, sessionFile, agentId);
  const filePath = candidates.find((p) => fs.existsSync(p));
  if (!filePath) {
    return [];
  }

  const boundedItems = Math.max(1, Math.min(maxItems, 50));
  const boundedChars = Math.max(20, Math.min(maxChars, 2000));
  // Scan a wide tail so that, after dropping tool calls and reasoning, enough
  // genuine conversation remains to fill `boundedItems`.
  const scanCount = Math.min(PREVIEW_SCAN_MESSAGES, PREVIEW_MAX_LINES);

  for (const readSize of PREVIEW_READ_SIZES) {
    const messages = readRecentMessagesFromTranscript(filePath, scanCount, readSize);
    const items = buildPreviewItems(messages, boundedItems, boundedChars);
    const isLastSize = readSize === PREVIEW_READ_SIZES[PREVIEW_READ_SIZES.length - 1];
    // Escalate the read window when the tail held only tool/reasoning noise, so a
    // larger slice can reach the last real exchange.
    if (items.length > 0 || isLastSize) {
      return items;
    }
  }

  return [];
}
