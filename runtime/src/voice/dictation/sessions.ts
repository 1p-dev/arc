/**
 * Active dictation session manager (per gateway connection).
 *
 * Guarantees:
 * - At most one active dictation session per browser connection (`connId`).
 * - Owning `connId` check on every audio/stop/cancel call.
 * - Immediate upstream WebSocket teardown on browser disconnect (`closeDictationSessionsForConn`),
 *   30 s audio idle timeout (`idle_timeout`), or 5-minute hard cap (`max_duration`).
 * - Chunked fallback runs encoded chunks sequentially through `transcribeWithRecordingChain`
 *   using temporary files deleted immediately; nothing is written to any workspace.
 * - Zero transcript text or credential values ever reach logs.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { operatorLanguageForTurn } from "../../agents/prompt/operator-section.js";
import type { AccountUseRefusal } from "../../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  RECORDING_TRANSCRIBER_REFUSAL,
  transcribeWithRecordingChain,
  type RecordingTranscriber,
} from "../../media-understanding/recording-transcriber.js";
import { transcribeAudioFileWithProvider } from "../../media-understanding/runtime.js";
import { withTempDownloadPath } from "../../plugin-sdk/temp-path.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { createLiveSttSession, type LiveSttSessionFactory } from "./providers.js";
import {
  formatDictationProviderName,
  resolveDictationRoutePlan,
  type DictationAccountUseRefusal,
  type DictationRoutingDeps,
} from "./routing.js";
import {
  DICTATION_CHUNK_FALLBACK_MS,
  DICTATION_IDLE_TIMEOUT_MS,
  DICTATION_MAX_DURATION_MS,
  DICTATION_STOP_FLUSH_TIMEOUT_MS,
  type DictationCloseReason,
  type DictationContext,
  type DictationEventPayload,
  type DictationMode,
  type DictationStartResponse,
  type LiveSttSession,
} from "./types.js";

const logVoice = createSubsystemLogger("voice");

/** Thrown when every candidate transcriber is refused by Use in Arc / Other people's use. */
export class DictationAccountUseError extends Error {
  readonly reason: AccountUseRefusal;
  readonly provider: string;
  readonly profileId?: string;

  constructor(refusal: DictationAccountUseRefusal) {
    super(refusal.message);
    this.name = "DictationAccountUseError";
    this.reason = refusal.reason;
    this.provider = refusal.provider;
    this.profileId = refusal.profileId;
  }
}

const SESSIONS_SLOT = Symbol.for("player-one.voice.dictation-sessions");

type EmitFn = (payload: DictationEventPayload) => void;

interface ActiveDictationSession {
  dictationId: string;
  connId: string;
  mode: DictationMode;
  provider: string;
  providerName: string;
  model: string;
  language?: string;
  context?: DictationContext;
  cfg: PlayerOneConfig;
  agentDir?: string;
  emit: EmitFn;
  live?: LiveSttSession;
  chunkedChain?: RecordingTranscriber[];
  chunkQueue: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  maxDurationTimer?: ReturnType<typeof setTimeout>;
  stopResolve?: () => void;
  /** Set while an intentional Stop or max_duration flush is waiting on upstream commit. */
  stoppingReason?: "stopped" | "max_duration";
  finalizing?: boolean;
  closed: boolean;
  startedAtMs: number;
  interimCount: number;
  finalCount: number;
}

interface SessionStore {
  byId: Map<string, ActiveDictationSession>;
  byConn: Map<string, string>;
  /** Tracks the latest in-flight start per connId so WS close or a newer start cancels stale connects. */
  pendingByConn: Map<string, symbol>;
}

function getStore(): SessionStore {
  const host = globalThis as unknown as Record<symbol, SessionStore | undefined>;
  let store = host[SESSIONS_SLOT];
  if (!store) {
    store = { byId: new Map(), byConn: new Map(), pendingByConn: new Map() };
    host[SESSIONS_SLOT] = store;
  }
  return store;
}

export interface DictationManagerDeps {
  routing?: DictationRoutingDeps;
  createLiveSession?: LiveSttSessionFactory;
  resolveLanguage?: typeof operatorLanguageForTurn;
  transcribeFile?: typeof transcribeAudioFileWithProvider;
  idleTimeoutMs?: number;
  maxDurationMs?: number;
  stopFlushTimeoutMs?: number;
}

function clearTimers(session: ActiveDictationSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  if (session.maxDurationTimer) {
    clearTimeout(session.maxDurationTimer);
    session.maxDurationTimer = undefined;
  }
}

function finalizeSession(
  session: ActiveDictationSession,
  reason: DictationCloseReason,
  opts: { emitClosed?: boolean } = {},
): void {
  if (session.closed || session.finalizing) {
    return;
  }
  session.finalizing = true;
  clearTimers(session);
  // Flush any held provider segments/interims before marking closed so every non-cancel
  // close (max_duration, stop timeout, idle timeout, fatal error) preserves heard speech.
  if (reason !== "cancelled" && opts.emitClosed !== false) {
    try {
      session.live?.flushPending?.();
    } catch {
      // Ignore flush errors during teardown.
    }
  }
  session.closed = true;
  const store = getStore();
  store.byId.delete(session.dictationId);
  if (store.byConn.get(session.connId) === session.dictationId) {
    store.byConn.delete(session.connId);
  }
  try {
    session.live?.close();
  } catch {
    // Ignore close errors.
  }
  session.stopResolve?.();
  session.stopResolve = undefined;
  const durationMs = Date.now() - session.startedAtMs;
  logVoice.info(
    `evt=dictation.closed id=${session.dictationId} mode=${session.mode} provider=${session.provider} model=${session.model} reason=${reason} durationMs=${durationMs} interims=${session.interimCount} finals=${session.finalCount}`,
  );
  if (opts.emitClosed !== false) {
    session.emit({ dictationId: session.dictationId, kind: "closed", reason });
  }
}

async function commitAndFinalizeLiveSession(
  session: ActiveDictationSession,
  reason: "stopped" | "max_duration",
  flushMs: number,
): Promise<void> {
  if (session.closed || session.finalizing) {
    return;
  }
  session.stoppingReason = reason;
  try {
    session.live?.commit();
  } catch {
    // Ignore commit errors; finalizeSession will still flush held segments.
  }
  await new Promise<void>((resolve) => {
    if (session.closed || session.finalizing) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, flushMs);
    timer.unref?.();
    session.stopResolve = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  finalizeSession(session, reason);
}

function resetIdleTimer(session: ActiveDictationSession, idleTimeoutMs: number): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  session.idleTimer = setTimeout(() => {
    finalizeSession(session, "idle_timeout");
  }, idleTimeoutMs);
  session.idleTimer.unref?.();
}

export async function startDictationSession(
  params: {
    connId: string;
    cfg: PlayerOneConfig;
    sessionKey?: string;
    agentId?: string;
    sampleRate?: number;
    context?: DictationContext;
    turnContext?: TurnUseContext;
    emit: EmitFn;
  },
  deps: DictationManagerDeps = {},
): Promise<DictationStartResponse> {
  const store = getStore();
  // One active or pending dictation per connection: stamp a per-conn token BEFORE
  // the first await so WS disconnect or a second concurrent start invalidates this one.
  const startToken = Symbol("dictation-start");
  store.pendingByConn.set(params.connId, startToken);
  const isStartCurrent = () => store.pendingByConn.get(params.connId) === startToken;

  const existingId = store.byConn.get(params.connId);
  if (existingId) {
    const existing = store.byId.get(existingId);
    if (existing) {
      finalizeSession(existing, "cancelled", { emitClosed: false });
    }
  }

  const resolveLanguage = deps.resolveLanguage ?? operatorLanguageForTurn;
  const language = resolveLanguage({ agentId: params.agentId, sessionKey: params.sessionKey });
  const sampleRate = params.sampleRate ?? 16_000;
  const agentDir = params.agentId ? resolveAgentDir(params.cfg, params.agentId) : undefined;
  let routePlan;
  try {
    routePlan = await resolveDictationRoutePlan(
      { cfg: params.cfg, agentId: params.agentId, agentDir, turnContext: params.turnContext },
      deps.routing,
    );
  } catch (error) {
    if (isStartCurrent()) {
      store.pendingByConn.delete(params.connId);
    }
    throw error;
  }
  if (!isStartCurrent()) {
    throw new Error("Dictation cancelled.");
  }
  const idleTimeoutMs = deps.idleTimeoutMs ?? DICTATION_IDLE_TIMEOUT_MS;
  const maxDurationMs = deps.maxDurationMs ?? DICTATION_MAX_DURATION_MS;
  const createLive = deps.createLiveSession ?? ((p) => createLiveSttSession(p));
  const dictationId = randomUUID();

  // 1) Try live Listening on calls candidates in order.
  const connectErrors: string[] = [];
  for (const candidate of routePlan.liveCandidates) {
    let sessionRef: ActiveDictationSession | null = null;
    const live = createLive({
      provider: candidate.provider,
      model: candidate.model,
      apiKey: candidate.connection.apiKey, // secret-scan-ok: resolved provider connection credential
      baseUrl: candidate.connection.baseUrl,
      sampleRate,
      language,
      context: params.context,
      callbacks: {
        onInterim: (text) => {
          if (!sessionRef || sessionRef.closed) {
            return;
          }
          sessionRef.interimCount += 1;
          sessionRef.emit({ dictationId, kind: "interim", text });
        },
        onFinal: (text) => {
          if (!sessionRef || sessionRef.closed) {
            return;
          }
          sessionRef.finalCount += 1;
          logVoice.debug(`evt=dictation.final id=${dictationId} provider=${candidate.provider} chars=${text.length}`);
          sessionRef.emit({ dictationId, kind: "final", text });
          if (sessionRef.stopResolve) {
            sessionRef.stopResolve();
          }
        },
        onError: (err) => {
          if (!sessionRef || sessionRef.closed) {
            return;
          }
          logVoice.warn(
            `evt=dictation.error id=${dictationId} provider=${candidate.provider} code=${err.code} fatal=${err.fatal}`,
          );
          sessionRef.emit({ dictationId, kind: "error", code: err.code, message: err.message, fatal: err.fatal });
          if (err.fatal) {
            finalizeSession(sessionRef, sessionRef.stoppingReason ?? "upstream_closed");
          }
        },
        onClose: (reason) => {
          if (!sessionRef || sessionRef.closed || sessionRef.finalizing) {
            return;
          }
          finalizeSession(sessionRef, sessionRef.stoppingReason ?? reason);
        },
      },
    });

    if (!isStartCurrent()) {
      throw new Error("Dictation cancelled.");
    }

    try {
      await live.connect();
      if (!isStartCurrent()) {
        throw new Error("Dictation cancelled.");
      }
      store.pendingByConn.delete(params.connId);
      const session: ActiveDictationSession = {
        dictationId,
        connId: params.connId,
        mode: "live",
        provider: candidate.provider,
        providerName: candidate.providerName,
        model: candidate.model,
        language,
        context: params.context,
        cfg: params.cfg,
        agentDir,
        emit: params.emit,
        live,
        chunkQueue: Promise.resolve(),
        closed: false,
        startedAtMs: Date.now(),
        interimCount: 0,
        finalCount: 0,
      };
      sessionRef = session;
      store.byId.set(dictationId, session);
      store.byConn.set(params.connId, dictationId);
      resetIdleTimer(session, idleTimeoutMs);
      const stopFlushMs = deps.stopFlushTimeoutMs ?? DICTATION_STOP_FLUSH_TIMEOUT_MS;
      session.maxDurationTimer = setTimeout(() => {
        void commitAndFinalizeLiveSession(session, "max_duration", stopFlushMs);
      }, maxDurationMs);
      session.maxDurationTimer.unref?.();

      logVoice.info(
        `evt=dictation.started id=${dictationId} mode=live provider=${candidate.provider} model=${candidate.model} language=${language ?? "detected"}`,
      );
      return {
        dictationId,
        mode: "live",
        provider: candidate.provider,
        providerName: candidate.providerName,
        model: candidate.model,
        ...(language ? { language } : {}),
        maxDurationMs,
      };
    } catch (error) {
      live.close();
      if (!isStartCurrent()) {
        throw new Error("Dictation cancelled.", { cause: error });
      }
      const msg = error instanceof Error ? error.message : String(error);
      connectErrors.push(`${candidate.provider}: ${msg}`);
      logVoice.warn(`evt=dictation.connect_failed provider=${candidate.provider} model=${candidate.model}`);
    }
  }

  if (!isStartCurrent()) {
    throw new Error("Dictation cancelled.");
  }

  // 2) Fallback to file-based chunked transcription (included Player One Voice Whisper first).
  if (routePlan.chunkedChain.length > 0) {
    store.pendingByConn.delete(params.connId);
    const primary = routePlan.chunkedChain[0];
    const providerName = formatDictationProviderName(primary.provider);
    const primaryModel = primary.model ?? "default";
    const session: ActiveDictationSession = {
      dictationId,
      connId: params.connId,
      mode: "chunked",
      provider: primary.provider,
      providerName,
      model: primaryModel,
      language,
      context: params.context,
      cfg: params.cfg,
      agentDir,
      emit: params.emit,
      chunkedChain: routePlan.chunkedChain,
      chunkQueue: Promise.resolve(),
      closed: false,
      startedAtMs: Date.now(),
      interimCount: 0,
      finalCount: 0,
    };
    store.byId.set(dictationId, session);
    store.byConn.set(params.connId, dictationId);
    resetIdleTimer(session, idleTimeoutMs);
    session.maxDurationTimer = setTimeout(() => {
      finalizeSession(session, "max_duration");
    }, maxDurationMs);
    session.maxDurationTimer.unref?.();

    logVoice.info(
      `evt=dictation.started id=${dictationId} mode=chunked provider=${primary.provider} model=${primaryModel} language=${language ?? "detected"} liveSkipped=${routePlan.liveRefusals.length + connectErrors.length}`,
    );
    return {
      dictationId,
      mode: "chunked",
      provider: primary.provider,
      providerName,
      model: primaryModel,
      ...(language ? { language } : {}),
      chunkMs: DICTATION_CHUNK_FALLBACK_MS,
      maxDurationMs,
    };
  }

  if (isStartCurrent()) {
    store.pendingByConn.delete(params.connId);
  }
  if (routePlan.accountRefusals.length > 0) {
    const refusal =
      routePlan.accountRefusals.find((r) => r.reason === "not_used_in_arc") ?? routePlan.accountRefusals[0];
    throw new DictationAccountUseError(refusal);
  }
  throw new Error(RECORDING_TRANSCRIBER_REFUSAL);
}

export async function pushDictationAudio(
  params: {
    connId: string;
    dictationId: string;
    audio: Buffer;
    mimeType?: string;
  },
  deps: DictationManagerDeps = {},
): Promise<void> {
  const store = getStore();
  const session = store.byId.get(params.dictationId);
  if (!session || session.closed || session.connId !== params.connId) {
    throw new Error("Dictation session not found or already closed.");
  }
  const idleTimeoutMs = deps.idleTimeoutMs ?? DICTATION_IDLE_TIMEOUT_MS;
  resetIdleTimer(session, idleTimeoutMs);

  if (session.mode === "live") {
    session.live?.sendPcm16(params.audio);
    return;
  }

  const chain = session.chunkedChain ?? [];
  if (chain.length === 0 || params.audio.length === 0) {
    return;
  }

  const transcribeFile = deps.transcribeFile ?? transcribeAudioFileWithProvider;
  const mime = params.mimeType || "audio/webm";
  const ext = mime.includes("mp4") ? "m4a" : "webm";

  const job = session.chunkQueue.then(async () => {
    if (session.closed) {
      return;
    }
    try {
      const result = await withTempDownloadPath(
        { prefix: "dictation-chunk", fileName: `chunk.${ext}` },
        async (filePath) => {
          await fs.writeFile(filePath, params.audio);
          return await transcribeWithRecordingChain(
            chain,
            (transcriber) =>
              transcribeFile({
                filePath,
                cfg: session.cfg,
                agentDir: session.agentDir,
                mime,
                ...transcriber,
                ...(session.language ? { language: session.language } : {}),
                ...(session.context?.prompt ? { prompt: session.context.prompt } : {}),
              }),
            {
              warn: (m) => logVoice.warn(m),
            },
          );
        },
      );
      if (session.closed) {
        return;
      }
      const text = result.text?.trim();
      if (text) {
        session.finalCount += 1;
        logVoice.info(
          `evt=dictation.chunk_transcribed id=${session.dictationId} bytes=${params.audio.length} chars=${text.length} provider=${result.provider ?? session.provider} model=${result.model ?? session.model}`,
        );
        session.emit({ dictationId: session.dictationId, kind: "final", text });
      }
    } catch (error) {
      if (session.closed) {
        return;
      }
      logVoice.warn(`evt=dictation.chunk_error id=${session.dictationId}`);
      session.emit({
        dictationId: session.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: error instanceof Error ? error.message : "Could not transcribe audio chunk.",
        fatal: false,
      });
    }
  });
  session.chunkQueue = job;
  await job;
}

export async function stopDictationSession(
  params: { connId: string; dictationId: string },
  deps: DictationManagerDeps = {},
): Promise<void> {
  const store = getStore();
  const session = store.byId.get(params.dictationId);
  if (!session || session.closed || session.connId !== params.connId) {
    return;
  }

  if (session.mode === "live") {
    const flushMs = deps.stopFlushTimeoutMs ?? DICTATION_STOP_FLUSH_TIMEOUT_MS;
    await commitAndFinalizeLiveSession(session, "stopped", flushMs);
    return;
  }

  // Wait for any in-flight chunk transcription to land before closing.
  await session.chunkQueue.catch(() => {});
  finalizeSession(session, "stopped");
}

export function cancelDictationSession(params: { connId: string; dictationId: string }): void {
  const store = getStore();
  const session = store.byId.get(params.dictationId);
  if (!session || session.closed || session.connId !== params.connId) {
    return;
  }
  finalizeSession(session, "cancelled");
}

/** Called from `ws-connection.ts` when a browser WebSocket closes so upstream STT billing stops at once. */
export function closeDictationSessionsForConn(connId: string): void {
  const store = getStore();
  // Invalidate any in-flight start so it closes its upstream immediately on connect.
  store.pendingByConn.delete(connId);
  const dictationId = store.byConn.get(connId);
  if (!dictationId) {
    return;
  }
  const session = store.byId.get(dictationId);
  if (session) {
    finalizeSession(session, "cancelled", { emitClosed: false });
  }
}

/** Test helper: inspect active session count for leak assertions. */
export function activeDictationSessionCount(): number {
  return getStore().byId.size;
}
