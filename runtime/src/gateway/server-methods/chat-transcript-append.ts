/**
 * Resolve a transcript file, make sure it exists, and append one row to it.
 *
 * WHY THIS IS NOT IN `chat.ts`. These four were private to the gateway's
 * busiest module, and the A2A adapter needs the assistant one to write a remote
 * agent's reply into the chat that agent owns. Exporting them from `chat.ts`
 * would have put the whole chat surface -- the reply pipeline, the command
 * registry, the channel dispatch -- into the A2A import graph, which is the
 * exact shape `src/plugin-sdk/plugin-graph-budget.test.ts` exists to catch. The
 * move changes nothing about what they do; it changes who has to load what to
 * call them.
 *
 * WHAT THIS OWNS AND WHAT IT DOES NOT. Path resolution, file creation and the
 * idempotency check. The row itself belongs to `chat-transcript-inject.ts`
 * beside this: it builds the injected message shape, writes it through the
 * bounded tail path and emits the transcript event. So this module is the
 * caller-facing wrapper and that one is the writer, and neither restates the
 * other.
 *
 * IDEMPOTENCY IS A READ OF THE FILE, not a cache. `transcriptHasIdempotencyKey`
 * scans the transcript for the key, so a retry after a restart still appends
 * once. A caller with a stable correlation key therefore gets append-once for
 * free, which is what the A2A projection relies on.
 */

import fs from "node:fs";
import path from "node:path";
import { createSessionTranscriptHeader, resolveSessionFilePath } from "../../config/sessions.js";
import type { SavedMedia } from "../../media/store.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { writeTranscriptHeaderSync } from "../../sessions/transcript-file.js";
import { transcriptHasIdempotencyKey } from "../system-entry.js";
import {
  appendInjectedAssistantMessageToTranscript,
  appendInjectedUserMessageToTranscript,
  type GatewayInjectedAbortMeta,
} from "./chat-transcript-inject.js";

/** What a caller learns from one append. */
export type TranscriptAppendResult = {
  ok: boolean;
  messageId?: string;
  message?: Record<string, unknown>;
  error?: string;
};

/**
 * The `Media*` fields a transcript row carries for a turn's attachments.
 *
 * Lives here because both writers that need them are here: the user append
 * below, and `chat.ts`'s media-path rewrite, which imports it back. One owner,
 * so the two cannot spell a stored field differently.
 */
export function resolveChatSendTranscriptMediaFields(savedImages: SavedMedia[]) {
  const mediaPaths = savedImages.map((entry) => entry.path);
  if (mediaPaths.length === 0) {
    return {};
  }
  const mediaTypes = savedImages.map((entry) => entry.contentType ?? "application/octet-stream");
  return {
    MediaPath: mediaPaths[0],
    MediaPaths: mediaPaths,
    MediaType: mediaTypes[0],
    MediaTypes: mediaTypes,
  };
}

/**
 * Where this session's transcript file is, or null when it cannot be worked out.
 *
 * Never throws: an unresolvable path is an ordinary refusal for every caller.
 */
export function resolveTranscriptPath(params: {
  sessionId: string;
  storePath: string | undefined;
  sessionFile?: string;
  agentId?: string;
}): string | null {
  const { sessionId, storePath, sessionFile, agentId } = params;
  if (!storePath && !sessionFile) {
    return null;
  }
  try {
    const sessionsDir = storePath ? path.dirname(storePath) : undefined;
    return resolveSessionFilePath(
      sessionId,
      sessionFile ? { sessionFile } : undefined,
      sessionsDir || agentId ? { sessionsDir, agentId } : undefined,
    );
  } catch {
    return null;
  }
}

/** Create the transcript with its header when it does not exist yet. */
export function ensureTranscriptFile(params: {
  transcriptPath: string;
  sessionId: string;
  playerOneSessionVersion?: number;
}): {
  ok: boolean;
  error?: string;
} {
  // Anything already there, a link included, is left as it is: the writers after this refuse a link (#169).
  if (fs.lstatSync(params.transcriptPath, { throwIfNoEntry: false })) {
    return { ok: true };
  }
  try {
    fs.mkdirSync(path.dirname(params.transcriptPath), { recursive: true });
    const header = createSessionTranscriptHeader({
      sessionId: params.sessionId,
      playerOneSessionVersion: params.playerOneSessionVersion,
    });
    // Another writer that made it first is carried on from, not written over (#169).
    writeTranscriptHeaderSync(params.transcriptPath, `${JSON.stringify(header)}\n`);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Append one assistant row that no model produced.
 *
 * A gateway notice, an aborted-run closer, or a remote agent's reply arriving
 * through A2A. `idempotencyKey` makes a retry append once.
 */
export function appendAssistantTranscriptMessage(params: {
  message: string;
  label?: string;
  sessionId: string;
  storePath: string | undefined;
  sessionFile?: string;
  agentId?: string;
  playerOneSessionVersion?: number;
  createIfMissing?: boolean;
  idempotencyKey?: string;
  abortMeta?: GatewayInjectedAbortMeta;
  system?: Record<string, unknown>;
  /** A remote live voice line's record (see voice/remote-live-voice.ts). */
  remoteLiveVoice?: Record<string, unknown>;
  /** The row's time, when it is not now (a remote live voice line is dated from when it began). */
  timestamp?: number;
  /** The canonical session key, so the live push does not have to find it. */
  broadcastSessionKey?: string;
  /** The model that wrote the reply, when one did: a coding harness's, on the `chat.send` path. */
  model?: { provider: string; model: string };
  /** The row is Arc's sentence on a message a coding harness refused (`sessions/harness-refusal-row.ts`). */
  harnessRefusal?: boolean;
}): TranscriptAppendResult {
  const transcriptPath = resolveTranscriptPath({
    sessionId: params.sessionId,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    agentId: params.agentId,
  });
  if (!transcriptPath) {
    return { ok: false, error: "transcript path not resolved" };
  }

  if (!fs.existsSync(transcriptPath)) {
    if (!params.createIfMissing) {
      return { ok: false, error: "transcript file not found" };
    }
    const ensured = ensureTranscriptFile({
      transcriptPath,
      sessionId: params.sessionId,
      playerOneSessionVersion: params.playerOneSessionVersion,
    });
    if (!ensured.ok) {
      return {
        ok: false,
        error: ensured.error ?? "failed to create transcript file",
      };
    }
  }

  if (params.idempotencyKey && transcriptHasIdempotencyKey(transcriptPath, params.idempotencyKey)) {
    return { ok: true };
  }

  return appendInjectedAssistantMessageToTranscript({
    transcriptPath,
    message: params.message,
    label: params.label,
    idempotencyKey: params.idempotencyKey,
    abortMeta: params.abortMeta,
    system: params.system,
    remoteLiveVoice: params.remoteLiveVoice,
    broadcastSessionKey: params.broadcastSessionKey,
    ...(params.model ? { model: params.model } : {}),
    ...(params.harnessRefusal ? { harnessRefusal: true } : {}),
    ...(params.timestamp === undefined ? {} : { now: params.timestamp }),
  });
}

/**
 * Persist an inbound user turn for the command path. When a slash command is
 * intercepted no agent run starts, so the embedded runner never writes the
 * user message. Mirrors appendAssistantTranscriptMessage: resolve the path,
 * create the file if needed, and dedupe on idempotencyKey so a duplicate send
 * (e.g. a retry) does not re-append the same command.
 */
export function appendUserTranscriptMessage(params: {
  message: string;
  savedImages: SavedMedia[];
  sessionKey: string;
  sessionId: string;
  storePath: string | undefined;
  sessionFile?: string;
  agentId?: string;
  playerOneSessionVersion?: number;
  idempotencyKey?: string;
  clientMessageId?: string;
  provenance?: InputProvenance;
  timestamp: number;
  createIfMissing?: boolean;
  /** A remote live voice line's record (see voice/remote-live-voice.ts). */
  remoteLiveVoice?: Record<string, unknown>;
  /** True when the row was appended without starting an embedded agent run
   *  (e.g. a slash command like `/compact`), so `closeInterruptedTurnIfNeeded`
   *  walks past it instead of treating it as a crashed turn. */
  appendedWithoutRun?: boolean;
}): TranscriptAppendResult {
  const transcriptPath = resolveTranscriptPath({
    sessionId: params.sessionId,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    agentId: params.agentId,
  });
  if (!transcriptPath) {
    return { ok: false, error: "transcript path not resolved" };
  }

  if (!fs.existsSync(transcriptPath)) {
    if (!params.createIfMissing) {
      return { ok: false, error: "transcript file not found" };
    }
    const ensured = ensureTranscriptFile({
      transcriptPath,
      sessionId: params.sessionId,
      playerOneSessionVersion: params.playerOneSessionVersion,
    });
    if (!ensured.ok) {
      return {
        ok: false,
        error: ensured.error ?? "failed to create transcript file",
      };
    }
  }

  if (params.idempotencyKey && transcriptHasIdempotencyKey(transcriptPath, params.idempotencyKey)) {
    return { ok: true };
  }

  return appendInjectedUserMessageToTranscript({
    transcriptPath,
    sessionKey: params.sessionKey,
    message: params.message,
    idempotencyKey: params.idempotencyKey,
    clientMessageId: params.clientMessageId,
    provenance: params.provenance,
    mediaFields: resolveChatSendTranscriptMediaFields(params.savedImages),
    now: params.timestamp,
    remoteLiveVoice: params.remoteLiveVoice,
    ...(params.appendedWithoutRun ? { appendedWithoutRun: true } : {}),
  });
}
