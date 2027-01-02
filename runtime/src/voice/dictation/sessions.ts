/**
 * Active dictation session manager (per gateway connection).
 *
 * Guarantees:
 * - At most one active dictation session per browser connection (`connId`).
 * - Owning `connId` check on every audio/stop/cancel call.
 * - Immediate upstream WebSocket teardown on browser disconnect (`closeDictationSessionsForConn`),
 *   30 s audio idle timeout (`idle_timeout`), or 5-minute hard cap (`max_duration`).
 * - Chunked fallback decodes chunks to PCM16 in memory, joins them, and settles completed pauses
 *   through `transcribeWithRecordingChain` using temporary files deleted immediately;
 *   nothing is written to any workspace.
 * - Zero transcript text or credential values ever reach logs.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { createDirectProviderAccountFailureReporter } from "../../agents/cooldown/provider-account-failure.js";
import { operatorLanguageForTurn } from "../../agents/prompt/operator-section.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import type { AccountUseRefusal } from "../../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  analyzePcm16Silence,
  decodeAudioFileToPcm16,
  encodePcm16Wav,
  prepareAudioForTranscription,
  splitDictationPcm16,
} from "../../media-understanding/audio-silence.js";
import { isMediaUnderstandingSkipError } from "../../media-understanding/errors.js";
import {
  RECORDING_TRANSCRIBER_REFUSAL,
  recordingTranscriberPoolRefusal,
  transcribeWithRecordingChain,
  transcriptionPoolLack,
  type RecordingTranscriber,
} from "../../media-understanding/recording-transcriber.js";
import { transcribeAudioFileWithProvider } from "../../media-understanding/runtime.js";
import { withTempDownloadPath } from "../../plugin-sdk/temp-path.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import {
  dictationAccountFailureError,
  dictationAccountFailureKind,
  dictationAccountFailureText,
  type DictationAccountFailureKind,
} from "./account-failure.js";
import { createLiveSttSession, type LiveSttSessionFactory } from "./providers.js";
import {
  formatDictationProviderName,
  resolveDictationRoutePlan,
  type DictationAccountUseRefusal,
  type DictationRoutingDeps,
  type LiveDictationCandidate,
} from "./routing.js";
import {
  DICTATION_CHUNK_FALLBACK_MS,
  DICTATION_IDLE_TIMEOUT_MS,
  DICTATION_MAX_DURATION_MS,
  DICTATION_REPLAY_MAX_MS,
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
  turnContext?: TurnUseContext;
  emit: EmitFn;
  live?: LiveSttSession;
  /** Live mode: the route plan's live candidates (already gated) and the one in use. */
  liveCandidates?: LiveDictationCandidate[];
  liveCandidateIndex?: number;
  /** Live mode: PCM since the last final, replayed to the next candidate on a switch (bounded). */
  replay?: { chunks: Buffer[]; bytes: number; maxBytes: number };
  /** True while moving to the next live candidate after an account failure. */
  switching?: boolean;
  /** Builds a live session on a candidate with this take's callbacks. */
  openLive?: (candidate: LiveDictationCandidate) => LiveSttSession;
  chunkedChain?: RecordingTranscriber[];
  chunkQueue: Promise<void>;
  openPcm?: Buffer;
  openTranscribed?: boolean;
  openTranscribedBytes?: number;
  resetEpoch?: number;
  pendingChunks?: number;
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
  trimmedMsTotal: number;
  skippedNoSpeechCount: number;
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
  prepareAudio?: typeof prepareAudioForTranscription;
  decodePcm16?: (filePath: string) => Promise<Buffer>;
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
    if (session.openPcm && !session.openTranscribed && reason !== "max_duration") {
      session.emit({
        dictationId: session.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message: "Some of your last words couldn't be turned into text.",
        fatal: true,
      });
    }
  }
  session.closed = true;
  session.openPcm = undefined;
  session.openTranscribed = false;
  session.openTranscribedBytes = 0;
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
  const silenceMeta =
    session.mode === "chunked"
      ? session.finalCount === 0 && session.interimCount === 0 && session.skippedNoSpeechCount > 0
        ? ` skipped=no_speech skippedChunks=${session.skippedNoSpeechCount}`
        : ` trimmedMs=${session.trimmedMsTotal}${session.skippedNoSpeechCount > 0 ? ` skippedChunks=${session.skippedNoSpeechCount}` : ""}`
      : "";
  logVoice.info(
    `evt=dictation.closed id=${session.dictationId} mode=${session.mode} provider=${session.provider} model=${session.model} reason=${reason} durationMs=${durationMs} interims=${session.interimCount} finals=${session.finalCount}${silenceMeta}`,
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

function replayMaxBytes(sampleRate: number): number {
  // PCM16 mono: two bytes per sample. The gateway clamps sampleRate to 8-48 kHz.
  return Math.round((sampleRate * 2 * DICTATION_REPLAY_MAX_MS) / 1000);
}

function rememberForReplay(session: ActiveDictationSession, pcm16: Buffer): void {
  const replay = session.replay;
  if (!replay || pcm16.length === 0) {
    return;
  }
  replay.chunks.push(pcm16);
  replay.bytes += pcm16.length;
  while (replay.bytes > replay.maxBytes && replay.chunks.length > 1) {
    const dropped = replay.chunks.shift();
    replay.bytes -= dropped?.length ?? 0;
  }
}

function clearReplay(session: ActiveDictationSession): void {
  if (session.replay) {
    session.replay.chunks = [];
    session.replay.bytes = 0;
  }
}

/**
 * Records a transcriber account that can't serve, as every other call to a provider does, so the next take and calls
 * listening on the same list pass over it until it recovers. The live candidates' accounts are read from the main
 * store, so it is recorded there. A record that fails never stops the take.
 */
function recordAccountFailure(
  candidate: LiveDictationCandidate,
  kind: DictationAccountFailureKind,
  cfg: PlayerOneConfig,
): void {
  const { provider, providerName, model, connection } = candidate;
  const reporter = createDirectProviderAccountFailureReporter({
    provider,
    profileId: connection.profileId,
    modelId: model,
    cfg,
  });
  reporter
    ?.report(dictationAccountFailureError({ provider, providerName, profileId: connection.profileId, kind }))
    .catch(() => logVoice.warn(`evt=dictation.account_failure_unrecorded provider=${provider}`));
}

/**
 * A live session on one candidate. Its callbacks act only while it is the take's
 * current upstream, so a superseded socket's late frames never reach the browser.
 */
function openCandidateLive(params: {
  candidate: LiveDictationCandidate;
  dictationId: string;
  sampleRate: number;
  language?: string;
  context?: DictationContext;
  cfg: PlayerOneConfig;
  createLive: LiveSttSessionFactory;
  getSession: () => ActiveDictationSession | null;
}): LiveSttSession {
  const { candidate, dictationId } = params;
  const current = (): ActiveDictationSession | undefined => {
    const session = params.getSession();
    return session && !session.closed && session.live === live ? session : undefined;
  };
  const live: LiveSttSession = params.createLive({
    provider: candidate.provider,
    model: candidate.model,
    apiKey: candidate.connection.apiKey, // secret-scan-ok: resolved provider connection credential
    baseUrl: candidate.connection.baseUrl,
    sampleRate: params.sampleRate,
    language: params.language,
    context: params.context,
    callbacks: {
      onInterim: (text) => {
        const session = current();
        if (!session) {
          return;
        }
        session.interimCount += 1;
        session.emit({ dictationId, kind: "interim", text });
      },
      onFinal: (text) => {
        const session = current();
        if (!session) {
          return;
        }
        session.finalCount += 1;
        // Audio up to here is transcribed: a later switch replays only what follows.
        clearReplay(session);
        logVoice.debug(`evt=dictation.final id=${dictationId} provider=${candidate.provider} chars=${text.length}`);
        session.emit({ dictationId, kind: "final", text });
        if (session.stopResolve) {
          session.stopResolve();
        }
      },
      onError: (err) => {
        const session = current();
        if (!session) {
          return;
        }
        logVoice.warn(
          `evt=dictation.error id=${dictationId} provider=${candidate.provider} code=${err.code} fatal=${err.fatal}`,
        );
        const accountFailure = dictationAccountFailureKind(err.code);
        if (accountFailure) {
          recordAccountFailure(candidate, accountFailure, params.cfg);
          void moveToNextLiveCandidate(session, accountFailure);
          return;
        }
        session.emit({ dictationId, kind: "error", code: err.code, message: err.message, fatal: err.fatal });
        if (err.fatal) {
          finalizeSession(session, session.stoppingReason ?? "upstream_closed");
        }
      },
      onClose: (reason) => {
        const session = current();
        if (!session || session.finalizing) {
          return;
        }
        finalizeSession(session, session.stoppingReason ?? reason);
      },
    },
  });
  return live;
}

/**
 * The current live transcriber's account cannot serve (out of credit, over quota,
 * key refused): move the take to the next live candidate of the route plan, which
 * already passed every gate the first pick did, and replay the audio since the
 * last final. With none left, end the take with a plain fatal error.
 */
async function moveToNextLiveCandidate(
  session: ActiveDictationSession,
  failure: DictationAccountFailureKind,
): Promise<void> {
  if (session.switching || session.closed || session.finalizing) {
    return;
  }
  session.switching = true;
  const reason = dictationAccountFailureText(session.providerName, failure);
  const failedProvider = session.provider;
  const old = session.live;
  session.live = undefined;
  try {
    old?.close();
  } catch {
    // Ignore close errors on the failed upstream.
  }
  const candidates = session.liveCandidates ?? [];
  const openLive = session.openLive;
  for (let index = (session.liveCandidateIndex ?? 0) + 1; openLive && index < candidates.length; index += 1) {
    if (session.closed) {
      return;
    }
    const candidate = candidates[index];
    let live: LiveSttSession | undefined;
    try {
      live = openLive(candidate);
      await live.connect();
    } catch {
      live?.close();
      logVoice.warn(`evt=dictation.connect_failed provider=${candidate.provider} model=${candidate.model}`);
      continue;
    }
    if (session.closed || session.finalizing) {
      live.close();
      return;
    }
    session.live = live;
    session.liveCandidateIndex = index;
    session.provider = candidate.provider;
    session.providerName = candidate.providerName;
    session.model = candidate.model;
    session.switching = false;
    const replay = session.replay;
    const replayBytes = replay?.bytes ?? 0;
    for (const chunk of replay?.chunks ?? []) {
      live.sendPcm16(chunk);
    }
    logVoice.info(
      `evt=dictation.provider_changed id=${session.dictationId} from=${failedProvider} provider=${candidate.provider} model=${candidate.model} code=${failure} replayBytes=${replayBytes}`,
    );
    session.emit({
      dictationId: session.dictationId,
      kind: "provider_changed",
      provider: candidate.provider,
      providerName: candidate.providerName,
      model: candidate.model,
      message: `${reason}. Now listening via ${candidate.providerName}.`,
    });
    if (session.stoppingReason) {
      // Stop arrived while switching: flush what was replayed.
      try {
        live.commit();
      } catch {
        // finalizeSession still flushes held segments.
      }
    }
    return;
  }
  session.switching = false;
  if (session.closed || session.finalizing) {
    return;
  }
  logVoice.warn(`evt=dictation.no_live_provider id=${session.dictationId} from=${failedProvider} code=${failure}`);
  session.emit({
    dictationId: session.dictationId,
    kind: "error",
    code: "no_live_provider",
    message: `${reason}, and no other live voice provider is available for dictation.`,
    fatal: true,
  });
  finalizeSession(session, session.stoppingReason ?? "upstream_closed");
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
  let sessionRef: ActiveDictationSession | null = null;
  const openLive = (candidate: LiveDictationCandidate): LiveSttSession =>
    openCandidateLive({
      candidate,
      dictationId,
      sampleRate,
      language,
      context: params.context,
      cfg: params.cfg,
      createLive,
      getSession: () => sessionRef,
    });
  for (const [index, candidate] of routePlan.liveCandidates.entries()) {
    const live = openLive(candidate);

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
        turnContext: params.turnContext,
        emit: params.emit,
        live,
        liveCandidates: routePlan.liveCandidates,
        liveCandidateIndex: index,
        replay: { chunks: [], bytes: 0, maxBytes: replayMaxBytes(sampleRate) },
        openLive,
        chunkQueue: Promise.resolve(),
        closed: false,
        startedAtMs: Date.now(),
        interimCount: 0,
        finalCount: 0,
        trimmedMsTotal: 0,
        skippedNoSpeechCount: 0,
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
      turnContext: params.turnContext,
      emit: params.emit,
      chunkedChain: routePlan.chunkedChain,
      chunkQueue: Promise.resolve(),
      closed: false,
      startedAtMs: Date.now(),
      interimCount: 0,
      finalCount: 0,
      trimmedMsTotal: 0,
      skippedNoSpeechCount: 0,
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
  // The chat's pool holds no transcriber's account: its own pool by name for its own person, never an account.
  throw new Error(
    routePlan.poolLack ? recordingTranscriberPoolRefusal(routePlan.poolLack) : RECORDING_TRANSCRIBER_REFUSAL,
  );
}

const CHUNK_ERROR_REASON_MAX_CHARS = 160;

function readChunkErrorField(
  error: unknown,
  keys: readonly string[],
  kind: "number" | "string",
): string | number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const obj = error as Record<string, unknown>;
  for (const key of keys) {
    const val = obj[key];
    if (kind === "number" && typeof val === "number" && Number.isInteger(val) && val > 0) {
      return val;
    }
    if (kind === "string" && typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return obj.cause !== undefined && obj.cause !== error ? readChunkErrorField(obj.cause, keys, kind) : undefined;
}

function formatDictationChunkErrorLog(
  session: Pick<ActiveDictationSession, "dictationId" | "provider" | "model">,
  error: unknown,
): string {
  const provider = (readChunkErrorField(error, ["provider"], "string") as string | undefined) || session.provider;
  const status = readChunkErrorField(error, ["status", "statusCode"], "number");
  const code = readChunkErrorField(error, ["code", "reason", "connectionReason"], "string");
  const rawReason = error instanceof Error ? error.message : typeof error === "string" ? error : "unknown error";
  const reason = redactSensitiveText(rawReason, { mode: "tools" })
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CHUNK_ERROR_REASON_MAX_CHARS);
  return [
    "evt=dictation.chunk_error",
    `id=${session.dictationId}`,
    `provider=${provider}`,
    ...(session.model ? [`model=${session.model}`] : []),
    ...(status !== undefined ? [`status=${status}`] : []),
    ...(code ? [`code=${code}`] : []),
    `reason=${JSON.stringify(reason || "unknown error")}`,
  ].join(" ");
}

function trimTranscribedOpen(session: ActiveDictationSession, pcm: Buffer | undefined, bytes: number): void {
  const kept = pcm?.subarray(bytes);
  session.openPcm = kept && kept.byteLength > 0 ? kept : undefined;
  session.openTranscribed = false;
  session.openTranscribedBytes = 0;
}

export async function pushDictationAudio(
  params: {
    connId: string;
    dictationId: string;
    audio: Buffer;
    mimeType?: string;
    resetBuffer?: boolean;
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
    if (params.audio.length === 0) {
      return;
    }
    rememberForReplay(session, params.audio);
    session.live?.sendPcm16(params.audio);
    return;
  }

  if (params.resetBuffer) {
    session.resetEpoch = (session.resetEpoch ?? 0) + 1;
    trimTranscribedOpen(session, session.openPcm, session.openTranscribedBytes ?? 0);
  }
  const chain = session.chunkedChain ?? [];
  if (chain.length === 0 || (params.audio.length === 0 && !params.resetBuffer)) {
    return;
  }

  const transcribeFile = deps.transcribeFile ?? transcribeAudioFileWithProvider;
  const prepareAudio = deps.prepareAudio ?? prepareAudioForTranscription;
  const mime = params.mimeType || "audio/webm";
  const ext = mime.includes("mp4") ? "m4a" : "webm";

  session.pendingChunks = (session.pendingChunks ?? 0) + 1;
  const job = session.chunkQueue.then(async () => {
    session.pendingChunks = Math.max(0, (session.pendingChunks ?? 1) - 1);
    if (session.closed) {
      return;
    }
    let keepOnError: Buffer | undefined;
    let runEpoch = session.resetEpoch ?? 0;
    let priorTranscribed = 0;
    try {
      type ChunkOut = { text?: string; provider?: string; model?: string; trimmedMs: number; skipped: boolean };
      const runChunk = (audio: Buffer, chunkMime: string, fileExt: string): Promise<ChunkOut> =>
        withTempDownloadPath({ prefix: "dictation-chunk", fileName: `chunk.${fileExt}` }, async (filePath) => {
          await fs.writeFile(filePath, audio);
          const prepared = await prepareAudio({ filePath, fileName: `chunk.${fileExt}` });
          if (prepared.kind === "silence" || session.closed) {
            return { trimmedMs: 0, skipped: true };
          }
          const runChain = (targetPath: string, targetMime: string) =>
            transcribeWithRecordingChain(
              chain,
              (transcriber) =>
                transcribeFile({
                  filePath: targetPath,
                  cfg: session.cfg,
                  agentDir: session.agentDir,
                  mime: targetMime,
                  ...transcriber,
                  ...(session.language ? { language: session.language } : {}),
                  ...(session.context?.prompt ? { prompt: session.context.prompt } : {}),
                }),
              {
                warn: (m) => logVoice.warn(m),
              },
            );
          if (prepared.kind === "trimmed") {
            const r = await withTempDownloadPath(
              { prefix: "dictation-chunk-trim", fileName: prepared.fileName },
              async (trimmedPath) => {
                await fs.writeFile(trimmedPath, prepared.buffer);
                return await runChain(trimmedPath, prepared.mime);
              },
            );
            return { ...r, trimmedMs: prepared.trimmedMs, skipped: false };
          }
          return { ...(await runChain(filePath, chunkMime)), trimmedMs: 0, skipped: false };
        });

      const chunkPcm =
        params.audio.length === 0
          ? Buffer.alloc(0)
          : await withTempDownloadPath({ prefix: "dictation-chunk", fileName: `chunk.${ext}` }, async (p) => {
              await fs.writeFile(p, params.audio);
              return await (deps.decodePcm16 ?? decodeAudioFileToPcm16)(p).catch(() => null);
            });
      if (session.closed) {
        return;
      }
      if (
        chunkPcm &&
        (chunkPcm.byteLength < 640 || analyzePcm16Silence(chunkPcm).kind === "silence") &&
        (!session.openPcm || session.openTranscribed)
      ) {
        if (session.openPcm) {
          session.openPcm = Buffer.concat([session.openPcm, chunkPcm.subarray(-32_000)]);
          session.openTranscribedBytes = session.openPcm.byteLength;
        }
        session.skippedNoSpeechCount += 1;
        logVoice.info(
          `evt=dictation.chunk_skipped id=${session.dictationId} bytes=${params.audio.length} skipped=no_speech`,
        );
        return;
      }
      const joined = chunkPcm ? (session.openPcm ? Buffer.concat([session.openPcm, chunkPcm]) : chunkPcm) : undefined;
      if (joined && session.pendingChunks) {
        session.openPcm = joined;
        session.openTranscribed = false;
        return;
      }
      const open = joined ?? session.openPcm;
      runEpoch = session.resetEpoch ?? 0;
      priorTranscribed = session.openTranscribedBytes ?? 0;
      keepOnError = open;
      const split = splitDictationPcm16(open ?? Buffer.alloc(0));
      const wavCall = (p: Buffer, kind: "interim" | "final") => ({
        audio: encodePcm16Wav(p),
        mime: "audio/wav",
        ext: "wav",
        kind,
        bytes: p.byteLength,
      });
      const calls = [
        ...split.parts.map((p) => wavCall(p, "final")),
        ...(split.rest.byteLength > 0 ? [wavCall(split.rest, joined ? "interim" : "final")] : []),
        ...(!joined ? [{ audio: params.audio, mime, ext, kind: "final" as const, bytes: params.audio.length }] : []),
      ];
      const results: Array<{ kind: "interim" | "final"; bytes: number; res: ChunkOut }> = [];
      for (const call of calls) {
        if (session.closed || (session.resetEpoch ?? 0) !== runEpoch) {
          break;
        }
        const exec = () => runChunk(call.audio, call.mime, call.ext);
        const res = session.turnContext ? await runInTurnUseScope(session.turnContext, exec) : await exec();
        results.push({ kind: call.kind, bytes: call.bytes, res });
      }
      if (session.closed) {
        return;
      }
      if ((session.resetEpoch ?? 0) !== runEpoch) {
        trimTranscribedOpen(session, open, priorTranscribed);
        return;
      }
      for (const { kind, bytes, res } of results) {
        if (res.skipped) {
          session.skippedNoSpeechCount += 1;
          logVoice.info(`evt=dictation.chunk_skipped id=${session.dictationId} bytes=${bytes} skipped=no_speech`);
          continue;
        }
        session.trimmedMsTotal += res.trimmedMs;
        const text = res.text?.trim();
        if (text) {
          if (kind === "final") {
            session.finalCount += 1;
          } else {
            session.interimCount += 1;
          }
          logVoice.info(
            `evt=dictation.chunk_${kind === "final" ? "transcribed" : "interim"} id=${session.dictationId} bytes=${bytes} chars=${text.length} trimmedMs=${res.trimmedMs} provider=${res.provider ?? session.provider} model=${res.model ?? session.model}`,
          );
          session.emit({ dictationId: session.dictationId, kind, text });
        }
      }
      session.openPcm = joined && split.rest.byteLength > 0 ? split.rest : undefined;
      session.openTranscribed = Boolean(session.openPcm);
      session.openTranscribedBytes = session.openPcm?.byteLength ?? 0;
    } catch (error) {
      if (session.closed) {
        return;
      }
      const keep = (session.resetEpoch ?? 0) !== runEpoch ? keepOnError?.subarray(priorTranscribed) : keepOnError;
      if (keep && keep.byteLength > 0) {
        session.openPcm = keep;
        session.openTranscribed = false;
      }
      logVoice.warn(formatDictationChunkErrorLog(session, error));
      if (keep && keep.byteLength > 60 * 32_000) {
        finalizeSession(session, "upstream_closed");
        return;
      }
      let message = error instanceof Error ? error.message : "Could not transcribe audio chunk.";
      if (isMediaUnderstandingSkipError(error) && error.connectionReason === "not-in-pool" && !error.lacksKind) {
        const readLack = () => transcriptionPoolLack(session.cfg);
        const poolLack = session.turnContext ? runInTurnUseScope(session.turnContext, readLack) : readLack();
        message = recordingTranscriberPoolRefusal(poolLack);
      }
      session.emit({
        dictationId: session.dictationId,
        kind: "error",
        code: "chunk_transcription_failed",
        message,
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

  // Wait for every queued chunk transcription (including any arriving while waiting) to finish.
  while (!session.closed) {
    const pending = session.chunkQueue;
    await pending.catch(() => {});
    if (session.chunkQueue === pending) {
      break;
    }
  }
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
