/**
 * The live voice call registry: who is on a call right now, on which chat, with
 * which speech stack, and the markers that open and close the call in the
 * transcript.
 *
 * This is NOT `agents/routing/voice-session.ts`. That module holds the routing
 * takeover state for a call (the model a caller picked mid-call, with a 24 h
 * TTL) and is driven from here; it cannot answer "is a call live on this chat",
 * which is what the prompt builder asks every turn.
 */
import { randomUUID } from "node:crypto";
import { beginVoiceRoutingSession, endVoiceRoutingSession } from "../agents/routing/voice-session.js";
import { SPEECH_SOCKETS, type SpeechSocket } from "../catalog/catalogue-format.js";
import { sessionIndexOnStart } from "../chat-catalog/session-index.js";
import { appendSystemEntryInSessionLane } from "../gateway/system-entry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { ensureAppendableSession } from "../sessions/chat-append-session.js";
import { isMessageOrigin, type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import { isVoiceSessionKey, VOICE_SESSION_KEY_MARKER } from "../sessions/session-key-utils.js";
import { attachSurface, detachSurface } from "../sessions/surface-presence.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { voiceCallStartedStarterData } from "./call-started-data.js";
import { FAST_VOICE_SET_LANGUAGE, type FastVoiceTool } from "./fast-voice-tool-specs.js";
import { voiceLanguageTag } from "./language-tag.js";
import { VOICE_SESSION_STATE_SYMBOL } from "./live-session-origin.js";
import type { RealtimeVoiceContext } from "./realtime-context.js";
import {
  pinRemoteLiveVoiceSkill,
  REMOTE_LIVE_VOICE_SKILL,
  remoteLiveVoiceOf,
  remoteVoiceModelName,
} from "./remote-live-voice.js";
import { VoiceStartRefusedError } from "./start-refusal.js";
import { clientStartMetadata } from "./telephony/call-metadata-keys.js";
import {
  buildTelephonyCallEntryData,
  buildTelephonyCallInstructions,
  describeTelephonyCall,
  readTelephonyCallMetadata,
  TELEPHONY_TRANSPORT,
} from "./telephony/entries.js";
import { DEFAULT_TURN_END_SILENCE_MS } from "./turn-end.js";

const logVoice = createSubsystemLogger("voice");

/** The skill that carries the spoken-reply rules. While a call is live it is
 *  force-loaded into the prompt every turn -- derived from the active-call
 *  registry below (see hasActiveVoiceCall), not a persisted pin. The prompt
 *  builder (resolveSkillVisibility) reads that registry so the body is present
 *  from the first spoken turn and the model never has to skills_load it. */
export const VOICE_SKILL = "channel-voice";

export type VoiceSessionRecord = {
  agentId: string;
  callId: string;
  // Fresh per call ATTEMPT (a new entry each time a call truly starts on this
  // session). The callId is derived from the URL and is identical across
  // restarts of the same chat, so it cannot distinguish attempts -- this can.
  // It scopes the call-started/ended in-stream entries' idempotency keys so a
  // RESTART writes a fresh "Voice call started" marker instead of being deduped
  // against the previous call (which left the model seeing only the stale
  // "Voice call ended ... rules no longer apply" entry -> replying as text).
  instanceId: string;
  /** Capable clients must present instanceId when ending this call. */
  instanceIdRequired?: boolean;
  sessionKey: string;
  transport: string;
  startedAt: string;
  updatedAt: string;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  /**
   * The language `set_language` switched this call to, which the voice-bot reported (`call-language.ts`). It is the
   * call's `sttLanguage` from then on, over the start's on every reconnect of the call (`buildRecord`), and goes with
   * the record when the call ends: a new call starts as before. Never written to the agent's voice config.
   */
  switchedLanguage?: string;
  sttCredentialId?: string;
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  /**
   * The socket the call streams its replies over (`liveCallSpeechModel`),
   * which the voice-bot opens for them: "text-to-dialogue" for a model
   * ElevenLabs serves only there, sent only to a voice-bot that announced it.
   */
  ttsSocket?: SpeechSocket;
  ttsCredentialId?: string;
  /**
   * The voice-bot reports a `set_language` switch (`control.language`, `call-language.ts`): set on a call offered
   * set_language, so a voice-bot never reports to a runtime that predates the report and would refuse it.
   */
  languageReport?: boolean;
  /**
   * Fast voice: the call runs wholly on OpenAI Realtime. Decided by the
   * gateway from the agent's setting when the call is prepared, and kept on
   * reconnect, so the voice-bot reads it from here rather than the browser.
   */
  realtimeMode?: boolean;
  /** The provider a fast-voice call runs on, e.g. "openai": the remote voice model is named after it. */
  realtimeProvider?: string;
  /**
   * The model catalogue's speech-to-speech model: the one a fast-voice call
   * runs on, and on any other call the one it could. Never the mode itself.
   */
  realtimeModel?: string;
  realtimeVoice?: string;
  /** The Realtime session's instructions. Tunnel-only: never returned to the browser. */
  realtimeInstructions?: string;
  /** The tools a Fast voice call's model may call (`fast-voice-tools.ts`). Tunnel-only, like the instructions. */
  realtimeTools?: FastVoiceTool[];
  /**
   * The opening in English (`fastVoiceOpening`), for a voice bot that predates `connectionCues`: it says it, then "I'm
   * listening", on every connection of the call. It goes once the shared voice bot reads `connectionCues`.
   */
  realtimeOpening?: string;
  /**
   * `connectionCues` again, on a Fast voice call only, for a voice bot built from main between the realtime cues
   * (d0755cc3e4) and the cues for every call, which reads only this name. No release carries one. It goes with
   * `realtimeOpening`. Derived from `connectionCues` in `buildRecord`, never given.
   */
  realtimeCues?: string[];
  /** The recent part of the call's chat (`realtime-context.ts`). Tunnel-only: it carries the chat's text. */
  realtimeContext?: RealtimeVoiceContext;
  /**
   * After a reconnect mid-reply the voice-bot asks for the rest itself and speaks it (`voice-resume.ts`): set when
   * the call started on a voice-bot that announced `VOICE_TUNNEL_CAPABILITY_VOICE_RESUME`, never on a Fast voice call.
   */
  voiceResume?: boolean;
  /**
   * What the voice bot says while the call connects, in order (`connection-cues.ts`), on a chained call as on a Fast
   * voice call: a new call's cues in its language, and nothing once the browser has reconnected the call
   * (voice.session.start). None leaves the voice bot its own English cues.
   */
  connectionCues?: string[];
  /**
   * How long the caller may fall silent before the call takes their words as finished (`turn-end.ts`). The gateway
   * decides it, and every record the registry builds carries one; a voice-bot that predates it ignores it and keeps
   * its own values.
   */
  turnEndSilenceMs?: number;
  metadata?: Record<string, unknown>;
  /** Who started the call (`VoiceSessionStartInput.startedByOrigin`); a reconnect keeps the more outside. */
  startedByOrigin?: MessageOrigin;
  /** Operator id of the authenticated human who started this call, when `startedByOrigin === "operator"`. */
  startedByOperatorId?: string;
  /**
   * Server-set on the live record in `voice.session.start` (never accepted in `VoiceSessionStartInput`): true when no
   * session row existed for the resolved `sessionKey` before this call began, so a deferred `voice.session.prime`
   * still knows the row was born with this call even if the UI patched settings first.
   */
  startedOnNewRow?: boolean;
};

export type VoiceSessionStartInput = {
  agentId?: string;
  callId?: string;
  instanceId?: string;
  instanceIdRequired?: boolean;
  sessionKey?: string;
  transport?: string;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  sttCredentialId?: string;
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  ttsSocket?: SpeechSocket;
  ttsCredentialId?: string;
  realtimeMode?: boolean;
  realtimeProvider?: string;
  realtimeModel?: string;
  realtimeVoice?: string;
  realtimeInstructions?: string;
  realtimeTools?: FastVoiceTool[];
  realtimeOpening?: string;
  realtimeContext?: RealtimeVoiceContext;
  voiceResume?: boolean;
  connectionCues?: string[];
  turnEndSilenceMs?: number;
  /**
   * A client's start (`voice.session.start`), not the phone code's: a live call keeps its agent and the
   * phone fields of its metadata (`clientStartMetadata`), and no new phone call starts this way.
   */
  fromClient?: boolean;
  metadata?: Record<string, unknown>;
  /**
   * Who started the call, as the gateway's door judged its client (`voice.session.start`): the operator's own
   * connection, or an app's or another client's (`api`). Never taken from a request body. A Fast voice request's turn
   * carries the more outside of it and the speaker's (`fast-voice-ask-agent.ts`, T-inside-rule).
   */
  startedByOrigin?: MessageOrigin;
  /** Operator id of the authenticated human who started this call, when `startedByOrigin === "operator"`. */
  startedByOperatorId?: string;
};

export type VoiceSessionLookup = {
  callId?: string;
  instanceId?: string;
  sessionKey?: string;
};

// The marker's one owner is `sessions/session-key-utils.ts`, light enough for the origin reader to import.
const VOICE_MARKER = VOICE_SESSION_KEY_MARKER;
const DEFAULT_TRANSPORT = "pipecat";

/**
 * The noun a transport's call markers use: "Voice call started", "Telephone
 * call ended", "follow the telephone call speech rules". One started builder
 * and one ended builder read it, so a future transport adds one row here.
 */
const CALL_NOUN_BY_TRANSPORT: Record<string, string> = {
  [TELEPHONY_TRANSPORT]: "Telephone call",
};

export function callNounForTransport(transport: string): string {
  return CALL_NOUN_BY_TRANSPORT[transport] ?? "Voice call";
}

// The plugin loader builds a second module graph over `player-one/plugin-sdk/*`, so a
// module reachable from both it and the runtime is evaluated twice and
// module-local state is invisible across the two: the voice.session.start RPC
// would register a session in one map instance while the before_prompt_build /
// before_model_resolve hooks read another, empty one -- no voice context and no
// channel-voice skill. Anchoring the registry on one process-global slot is
// what makes both evaluations share one instance. Proved by
// `plugin-graph-singleton.test.ts` beside this file, in both directions.
type VoiceSessionState = {
  sessionsBySessionKey: Map<string, VoiceSessionRecord>;
  sessionKeyByCallId: Map<string, string>;
  primeRuns: VoicePrimeRun[];
  preferredPrimeRun?: VoicePrimeRun;
  preparationLeases: Map<
    string,
    {
      instanceId: string;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  endedMarkerRetries: Map<string, Array<ReturnType<typeof setTimeout>>>;
  /** Told once per ended call, after the registry row is gone; telephony closes its durable copy here. */
  endedListeners: Set<(session: VoiceSessionRecord) => void>;
  /**
   * The prime turn each call has in flight, by chat, so the call's end can
   * stop it. A prime belongs to one call instance (#903).
   */
  primesInFlight: Map<string, { instanceId: string; controller: AbortController }>;
};

const voiceState = resolveGlobalSingleton<VoiceSessionState>(VOICE_SESSION_STATE_SYMBOL, () => ({
  sessionsBySessionKey: new Map<string, VoiceSessionRecord>(),
  sessionKeyByCallId: new Map<string, string>(),
  primeRuns: [],
  preparationLeases: new Map(),
  endedMarkerRetries: new Map(),
  endedListeners: new Set(),
  primesInFlight: new Map(),
}));

const sessionsBySessionKey = voiceState.sessionsBySessionKey;
const sessionKeyByCallId = voiceState.sessionKeyByCallId;
const preparationLeases = voiceState.preparationLeases;
const endedMarkerRetries = voiceState.endedMarkerRetries;

/**
 * Runs a call's prime turn and resolves when it has finished. `signal` aborts
 * when the call ends first: the runner then stops the turn and rejects, rather
 * than letting it run on for a call nobody is on (#903).
 */
type VoicePrimeRun = (
  params: {
    sessionKey: string;
    message: string;
    deliver: false;
    idempotencyKey: string;
    routing: {
      surface: "voice";
      voiceMode: true;
    };
    inputSystemEntry: VoiceCallSystemEntry;
    suppressAssistantDisplay: true;
  },
  options: { signal: AbortSignal },
) => Promise<{ runId: string }>;

export type VoiceCallSystemEntry = {
  type: "mode-change";
  text: string;
  severity: "info";
  rollupKey: string;
  modelContextLimit: number;
  data: Record<string, unknown>;
  idempotencyKey: string;
};

/**
 * Register a trusted gateway runtime that can issue the invisible prime.
 *
 * Player One can evaluate this plugin in both gateway-bound and hook-only
 * contexts. Keep every candidate until one works instead of allowing a later
 * hook-only evaluation to replace the usable runtime runner.
 */
export function configureVoicePrimeRuntime(run: VoicePrimeRun): void {
  if (!voiceState.primeRuns.includes(run)) {
    voiceState.primeRuns.unshift(run);
  }
}

function isUnavailableVoicePrimeRuntime(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /subagent methods are only available during a gateway request|requires a gateway request scope|No scope set/i.test(
    message,
  );
}

async function runVoicePrime(
  params: Parameters<VoicePrimeRun>[0],
  options: Parameters<VoicePrimeRun>[1],
): Promise<{ runId: string }> {
  const candidates = [
    ...voiceState.primeRuns,
    ...(voiceState.preferredPrimeRun ? [voiceState.preferredPrimeRun] : []),
  ].filter((run, index, all) => all.indexOf(run) === index);
  if (candidates.length === 0) {
    throw new Error("Voice call preparation runtime is unavailable.");
  }

  let unavailableError: unknown;
  for (const run of candidates) {
    try {
      const result = await run(params, options);
      voiceState.preferredPrimeRun = run;
      voiceState.primeRuns = [run];
      return result;
    } catch (error) {
      if (!isUnavailableVoicePrimeRuntime(error)) {
        voiceState.preferredPrimeRun = run;
        throw error;
      }
      unavailableError = error;
      voiceState.primeRuns = voiceState.primeRuns.filter((candidate) => candidate !== run);
      if (voiceState.preferredPrimeRun === run) {
        voiceState.preferredPrimeRun = undefined;
      }
    }
  }

  throw unavailableError ?? new Error("Voice call preparation runtime is unavailable.");
}

/**
 * Is a voice call live on this session right now? The single source of truth
 * for "in voice mode" -- the prompt builder calls this every turn to decide
 * whether to force-load the channel-voice skill (see resolveSkillVisibility),
 * so voice mode is derived from the live registry, never a persisted flag that
 * can get stuck (the old loadedSkills pin wrote to a session store that no
 * longer exists, leaving calls stuck in non-voice mode). The registry lives on
 * globalThis so the before_prompt_build hook and the runtime RPC share it.
 */
export function hasActiveVoiceCall(sessionKey: string): boolean {
  if (!sessionKey) {
    return false;
  }
  return sessionsBySessionKey.has(sessionKey);
}

/** Is a remote live voice call live on this session: one the agent is not on? */
export function hasActiveRemoteLiveVoiceCall(sessionKey: string): boolean {
  const session = sessionKey ? sessionsBySessionKey.get(sessionKey) : undefined;
  return !!session && remoteLiveVoiceOf(session) !== undefined;
}

/**
 * Pin the skills a call marker says it activates (`data.loadedSkills`) into the
 * session's `loadedSkills`. The remote live voice markers carry the channel
 * skill; every other call's carry none, so this does nothing for them.
 */
function activateEntrySkills(session: VoiceSessionRecord, data: Record<string, unknown>): void {
  const names = Array.isArray(data.loadedSkills) ? data.loadedSkills : [];
  if (names.includes(REMOTE_LIVE_VOICE_SKILL)) {
    pinRemoteLiveVoiceSkill(session.agentId, session.sessionKey);
  }
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function cleanMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value).filter(([key]) => typeof key === "string");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function deriveCallIdFromSessionKey(sessionKey: string): string | undefined {
  const index = sessionKey.indexOf(VOICE_MARKER);
  if (index < 0) {
    return undefined;
  }
  const suffix = sessionKey.slice(index + VOICE_MARKER.length).trim();
  return suffix || undefined;
}

function resolveLookupSessionKey(input: VoiceSessionLookup): string | undefined {
  const sessionKey = cleanString(input.sessionKey);
  if (sessionKey) {
    return sessionKey;
  }
  const callId = cleanString(input.callId);
  if (!callId) {
    return undefined;
  }
  return sessionKeyByCallId.get(callId);
}

function formatProviderModel(provider?: string, model?: string): string | undefined {
  if (provider && model) {
    return `${provider}/${model}`;
  }
  return model ?? provider;
}

function formatTtsLabel(session: VoiceSessionRecord): string | undefined {
  const label = formatProviderModel(session.ttsProvider, session.ttsModel);
  if (!label) {
    return undefined;
  }
  return session.ttsVoiceId ? `${label} voice ${session.ttsVoiceId}` : label;
}

function buildRecord(
  existing: VoiceSessionRecord | undefined,
  input: VoiceSessionStartInput,
  sessionKey: string,
  callId: string,
): VoiceSessionRecord {
  const now = new Date().toISOString();
  // The voice-bot's own start (a reconnect over the tunnel) carries none of these, so the mode the gateway decided
  // survives it.
  const realtime = realtimeFields(input, existing);
  // An empty list is a start's own answer (a reconnect says nothing), so it replaces the call's; none keeps it, and
  // the voice-bot's own start (control.start) never names one.
  const connectionCues = Array.isArray(input.connectionCues) ? input.connectionCues : existing?.connectionCues;
  const live = input.fromClient ? existing : undefined;
  // A call never changes how it is carried: a phone call stays one whatever a client or the voice bot names.
  const transport = existing?.transport ?? cleanString(input.transport) ?? DEFAULT_TRANSPORT;
  return {
    agentId: live?.agentId ?? cleanString(input.agentId) ?? existing?.agentId ?? "main",
    callId,
    sessionKey,
    transport,
    // Keep the same instance across reconnects (existing record), mint a fresh
    // one for a genuinely new call (no existing record -> a restart after end).
    instanceId: existing?.instanceId ?? cleanString(input.instanceId) ?? randomUUID(),
    instanceIdRequired: existing?.instanceIdRequired ?? input.instanceIdRequired,
    ...((existing?.voiceResume ?? input.voiceResume) ? { voiceResume: true } : {}),
    startedAt: existing?.startedAt ?? now,
    updatedAt: now,
    sttProvider: cleanString(input.sttProvider) ?? existing?.sttProvider,
    sttModel: cleanString(input.sttModel) ?? existing?.sttModel,
    // A reconnect of a call set_language switched stays in that language, over the browser's and the agent's
    // config (voice.session.start) and the voice-bot's echo of the call's first one (control.start). `existing`
    // is the live record on this chat, and only for the same call: startVoiceSession refuses a start that names
    // another call or attempt, and the record goes when the call ends.
    sttLanguage:
      existing?.switchedLanguage ?? voiceLanguageTag(input.sttLanguage) ?? voiceLanguageTag(existing?.sttLanguage),
    ...(existing?.switchedLanguage ? { switchedLanguage: existing.switchedLanguage } : {}),
    sttCredentialId: cleanString(input.sttCredentialId) ?? existing?.sttCredentialId,
    ttsProvider: cleanString(input.ttsProvider) ?? existing?.ttsProvider,
    ttsModel: cleanString(input.ttsModel) ?? existing?.ttsModel,
    ttsVoiceId: cleanString(input.ttsVoiceId) ?? existing?.ttsVoiceId,
    ttsInstructions: cleanString(input.ttsInstructions) ?? existing?.ttsInstructions,
    ttsSpeed: input.ttsSpeed ?? existing?.ttsSpeed,
    ttsSocket: ttsSocketFor(input, existing),
    ttsCredentialId: cleanString(input.ttsCredentialId) ?? existing?.ttsCredentialId,
    turnEndSilenceMs: turnEndSilenceFor(input, existing),
    ...realtime,
    ...(connectionCues === undefined
      ? {}
      : { connectionCues, ...(realtime.realtimeMode ? { realtimeCues: connectionCues } : {}) }),
    metadata: input.fromClient
      ? clientStartMetadata(cleanMetadata(input.metadata), existing?.metadata)
      : (cleanMetadata(input.metadata) ?? existing?.metadata),
    ...startedByFieldsFor(input, existing, transport),
    ...(existing?.startedOnNewRow === true ? { startedOnNewRow: true } : {}),
  };
}

/**
 * A reconnect never widens who started the call: the more outside of the two
 * origins, or the one that is known. A telephony call always records `"phone"`
 * without `startedByOperatorId`. `startedByOperatorId` is kept only when the
 * resolved origin is `"operator"`, preserving the original starter across
 * reconnects and dropping it if a reconnect narrows the call outside.
 */
function startedByFieldsFor(
  input: VoiceSessionStartInput,
  existing: VoiceSessionRecord | undefined,
  transport: string,
): { startedByOrigin?: MessageOrigin; startedByOperatorId?: string } {
  if (transport === TELEPHONY_TRANSPORT) {
    return { startedByOrigin: "phone" };
  }
  const given = isMessageOrigin(input.startedByOrigin) ? input.startedByOrigin : undefined;
  const kept = existing?.startedByOrigin;
  const origin = given && kept ? moreOutsideOrigin(kept, given) : (given ?? kept);
  if (!origin) {
    return {};
  }
  if (origin !== "operator") {
    return { startedByOrigin: origin };
  }
  const operatorId = existing?.startedByOperatorId ?? cleanString(input.startedByOperatorId);
  return {
    startedByOrigin: origin,
    ...(operatorId ? { startedByOperatorId: operatorId } : {}),
  };
}

/**
 * The socket the call's replies stream over: the start's, when it names a
 * socket the catalogue knows. The voice-bot's own start (control.start) echoes
 * the call's socket or names none, and keeps the one the call started with; a
 * start naming another model and no socket drops it, so it never pairs with a
 * model it was not chosen for.
 */
function ttsSocketFor(
  input: VoiceSessionStartInput,
  existing: VoiceSessionRecord | undefined,
): SpeechSocket | undefined {
  const named = SPEECH_SOCKETS.find((socket) => socket === input.ttsSocket);
  if (named) {
    return named;
  }
  const model = cleanString(input.ttsModel);
  return !model || model === existing?.ttsModel ? existing?.ttsSocket : undefined;
}

/** The start's pause when it names a usable one, else the call's own (a reconnect), else the default. */
function turnEndSilenceFor(input: VoiceSessionStartInput, existing: VoiceSessionRecord | undefined): number {
  const named = input.turnEndSilenceMs;
  if (typeof named === "number" && Number.isFinite(named) && named > 0) {
    return Math.round(named);
  }
  return existing?.turnEndSilenceMs ?? DEFAULT_TURN_END_SILENCE_MS;
}

function realtimeFields(
  input: VoiceSessionStartInput,
  existing: VoiceSessionRecord | undefined,
): Pick<
  VoiceSessionRecord,
  | "realtimeMode"
  | "realtimeProvider"
  | "realtimeModel"
  | "realtimeVoice"
  | "realtimeInstructions"
  | "realtimeTools"
  | "realtimeOpening"
  | "realtimeContext"
  | "languageReport"
> {
  // Each kept on its own: a Realtime model on the session says the call COULD
  // run speech to speech; only `realtimeMode`, from the agent's switch, says it does.
  const realtimeMode = input.realtimeMode === true ? true : existing?.realtimeMode;
  const realtimeProvider = cleanString(input.realtimeProvider) ?? existing?.realtimeProvider;
  const realtimeModel = cleanString(input.realtimeModel) ?? existing?.realtimeModel;
  const realtimeVoice = cleanString(input.realtimeVoice) ?? existing?.realtimeVoice;
  const realtimeInstructions = cleanString(input.realtimeInstructions) ?? existing?.realtimeInstructions;
  const realtimeTools = Array.isArray(input.realtimeTools) ? input.realtimeTools : existing?.realtimeTools;
  const realtimeOpening = cleanString(input.realtimeOpening) ?? existing?.realtimeOpening;
  const realtimeContext =
    input.realtimeContext && Array.isArray(input.realtimeContext.messages)
      ? input.realtimeContext
      : existing?.realtimeContext;
  return {
    ...(realtimeMode === undefined ? {} : { realtimeMode }),
    ...(realtimeProvider === undefined ? {} : { realtimeProvider }),
    ...(realtimeModel === undefined ? {} : { realtimeModel }),
    ...(realtimeVoice === undefined ? {} : { realtimeVoice }),
    ...(realtimeInstructions === undefined ? {} : { realtimeInstructions }),
    ...(realtimeTools === undefined ? {} : { realtimeTools }),
    ...(realtimeOpening === undefined ? {} : { realtimeOpening }),
    ...(realtimeContext === undefined ? {} : { realtimeContext }),
    // The gateway's tools decide it, never a peer's start: control.start drops the voice-bot's tools.
    ...(realtimeTools?.some((tool) => tool.name === FAST_VOICE_SET_LANGUAGE) ? { languageReport: true } : {}),
  };
}

/**
 * A voice session as the browser may see it: without the Realtime
 * instructions, which carry the operator's notes, the recent chat it was
 * given, or the tools, which only the voice bot uses.
 */
export function browserVoiceSession(session: VoiceSessionRecord): VoiceSessionRecord {
  const {
    realtimeInstructions: _instructions,
    realtimeTools: _tools,
    realtimeContext: _context,
    startedOnNewRow: _startedOnNewRow,
    ...rest
  } = session;
  return rest;
}

function storeVoiceSession(record: VoiceSessionRecord, previousCallId?: string): VoiceSessionRecord {
  if (previousCallId && previousCallId !== record.callId) {
    sessionKeyByCallId.delete(previousCallId);
    detachSurface(record.sessionKey, "voice", previousCallId);
  }
  sessionsBySessionKey.set(record.sessionKey, record);
  sessionKeyByCallId.set(record.callId, record.sessionKey);
  syncVoiceSurface(record);
  return record;
}

/**
 * Mirror the live call into the surface-presence registry so the standing
 * `[Active surfaces: ...]` line lists the call with its speech stack and any
 * per-call model override (see buildSurfaceContext in surface-presence.ts).
 * Re-synced on every start/update so a mid-call model switch shows on the
 * very next turn. `persistent` exempts the call from the presence TTL sweep:
 * its lifetime is owned by this registry, not by viewer refreshes.
 */
function syncVoiceSurface(session: VoiceSessionRecord): void {
  const extraLines = [
    `[Live voice call | Agent: ${session.agentId} | Call ID: ${session.callId} | Transport: ${session.transport}]`,
  ];
  // A phone call names its line and numbers every turn, so the model knows
  // who is on the line without scrolling back to the started entry.
  const telephony = readTelephonyCallMetadata(session);
  if (telephony) {
    extraLines.push(
      `[Phone call: ${describeTelephonyCall(telephony)} | Line: ${telephony.lineId} | Provider: ${telephony.provider}]`,
    );
  }

  const sttLabel = formatProviderModel(session.sttProvider, session.sttModel);
  const ttsLabel = formatTtsLabel(session);
  if (sttLabel || ttsLabel) {
    const speechBits: string[] = [];
    if (sttLabel) {
      speechBits.push(`STT ${sttLabel}${session.sttLanguage ? ` (${session.sttLanguage})` : ""}`);
    }
    if (ttsLabel) {
      speechBits.push(`TTS ${ttsLabel}`);
    }
    extraLines.push(`[Speech stack: ${speechBits.join(" | ")}]`);
  }

  const noun = callNounForTransport(session.transport);
  attachSurface(session.sessionKey, {
    surface: "voice",
    instanceId: session.callId,
    // The presence descriptor's own label is the browser call's; a transport
    // with its own noun names itself in the standing line.
    ...(noun !== callNounForTransport(DEFAULT_TRANSPORT)
      ? { label: `live ${noun.toLowerCase()} (replies are spoken aloud)` }
      : {}),
    extraLines,
    // No skills_load instruction: while this call is in the registry the
    // prompt builder force-loads channel-voice every turn (hasActiveVoiceCall),
    // so its body is always present. The standing line below just states the
    // surface; the speech rules arrive as the loaded skill.
    firstTurnInstruction: `[Your replies are spoken aloud -- follow the ${noun.toLowerCase()} speech rules.]`,
    persistent: true,
  });
}

export { isVoiceSessionKey };

export function buildVoiceSessionKey(agentId: string, callId?: string): string {
  const resolvedAgentId = cleanString(agentId) ?? "main";
  const resolvedCallId = cleanString(callId) ?? randomUUID();
  return `agent:${resolvedAgentId}${VOICE_MARKER}${resolvedCallId}`;
}

export function startVoiceSession(input: VoiceSessionStartInput): VoiceSessionRecord {
  const requestedSessionKey = cleanString(input.sessionKey);

  const agentId = cleanString(input.agentId) ?? "main";
  const requestedCallId = cleanString(input.callId);
  // A start that names only its call means the chat that call's key is built from, which may already be live.
  const lookupKey =
    requestedSessionKey ?? (requestedCallId ? buildVoiceSessionKey(agentId, requestedCallId) : undefined);
  const existing = lookupKey ? sessionsBySessionKey.get(lookupKey) : undefined;
  const requestedInstanceId = cleanString(input.instanceId);
  if (
    existing &&
    ((requestedCallId && requestedCallId !== existing.callId) ||
      (requestedInstanceId && requestedInstanceId !== existing.instanceId))
  ) {
    throw new VoiceStartRefusedError("A newer call has taken this one's place.");
  }
  const callId =
    requestedCallId ??
    existing?.callId ??
    (requestedSessionKey ? deriveCallIdFromSessionKey(requestedSessionKey) : undefined) ??
    randomUUID();
  const sessionKey = requestedSessionKey ?? buildVoiceSessionKey(agentId, callId);
  // A call has one record. A start that arrives after the call moved to another chat would make a second one, and
  // point the call's id at it.
  const liveIn = sessionKeyByCallId.get(callId);
  if (liveIn && liveIn !== sessionKey && sessionsBySessionKey.has(liveIn)) {
    throw new VoiceStartRefusedError("That call is live in another chat.");
  }
  if (input.fromClient && !existing && cleanString(input.transport) === TELEPHONY_TRANSPORT) {
    throw new VoiceStartRefusedError("A phone call starts on its phone line, not from a client.");
  }
  const record = buildRecord(existing, input, sessionKey, callId);
  return storeVoiceSession(record, existing?.callId);
}

export function getVoiceSession(input: VoiceSessionLookup): VoiceSessionRecord | undefined {
  const sessionKey = resolveLookupSessionKey(input);
  if (!sessionKey) {
    return undefined;
  }
  const session = sessionsBySessionKey.get(sessionKey);
  if (!session) {
    return undefined;
  }

  // A caller normally sends every locator it knows. Treat them as a
  // conjunction, not alternatives, so delayed cleanup for an older call can
  // never end a newer record that now occupies the same chat session key.
  const callId = cleanString(input.callId);
  if (callId && callId !== session.callId) {
    return undefined;
  }
  const instanceId = cleanString(input.instanceId);
  if (instanceId && instanceId !== session.instanceId) {
    return undefined;
  }
  return session;
}

export function touchVoiceSession(sessionKey: string): VoiceSessionRecord | undefined {
  const existing = sessionsBySessionKey.get(sessionKey);
  if (!existing) {
    return undefined;
  }
  const updated: VoiceSessionRecord = {
    ...existing,
    updatedAt: new Date().toISOString(),
  };
  sessionsBySessionKey.set(sessionKey, updated);
  sessionKeyByCallId.set(updated.callId, updated.sessionKey);
  return updated;
}

/**
 * Re-key a live record to a new call id and merge metadata, keeping the
 * attempt (instanceId). A prepared outbound call is registered under our
 * token; when the provider's first turn arrives the record takes the
 * provider's call id so every later turn finds the chat by that id. Undefined
 * when the session is not live.
 */
export function rebindVoiceSessionCall(params: {
  sessionKey: string;
  callId: string;
  metadata?: Record<string, unknown>;
}): VoiceSessionRecord | undefined {
  const existing = sessionsBySessionKey.get(params.sessionKey);
  if (!existing) {
    return undefined;
  }
  const callId = cleanString(params.callId) ?? existing.callId;
  const merged: Record<string, unknown> = { ...existing.metadata };
  for (const [key, value] of Object.entries(params.metadata ?? {})) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  const updated: VoiceSessionRecord = {
    ...existing,
    callId,
    updatedAt: new Date().toISOString(),
    metadata: cleanMetadata(merged),
  };
  return storeVoiceSession(updated, existing.callId);
}

/** Merge facts learned mid-call (a control URL, the last spoken reply) into the live record. */
export function updateVoiceSessionMetadata(
  sessionKey: string,
  patch: Record<string, unknown>,
): VoiceSessionRecord | undefined {
  const existing = sessionsBySessionKey.get(sessionKey);
  if (!existing) {
    return undefined;
  }
  const merged: Record<string, unknown> = { ...existing.metadata };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  const updated: VoiceSessionRecord = {
    ...existing,
    updatedAt: new Date().toISOString(),
    metadata: cleanMetadata(merged),
  };
  return storeVoiceSession(updated);
}

/**
 * Atomically move a live call from its current chat (e.g. an unconfirmed
 * holding chat) to a target chat (e.g. main) once verified. Detaches the voice
 * surface and routing session on the old chat and re-attaches them on the
 * target chat without firing call-ended listeners. Returns undefined if the
 * call is no longer live or if the target chat already holds a live call.
 */
export function moveVoiceSessionToChat(params: {
  sessionKey: string;
  callId: string;
  targetSessionKey: string;
  metadataPatch?: Record<string, unknown>;
}): VoiceSessionRecord | undefined {
  const fromKey = cleanString(params.sessionKey);
  const toKey = cleanString(params.targetSessionKey);
  const callId = cleanString(params.callId);
  if (!fromKey || !toKey || !callId) {
    return undefined;
  }
  const existing = sessionsBySessionKey.get(fromKey);
  if (!existing || existing.callId !== callId) {
    return undefined;
  }
  if (fromKey === toKey) {
    return params.metadataPatch ? updateVoiceSessionMetadata(fromKey, params.metadataPatch) : existing;
  }
  if (sessionsBySessionKey.has(toKey)) {
    return undefined;
  }
  cancelVoiceSessionPreparationLease(existing);
  sessionsBySessionKey.delete(fromKey);
  detachSurface(fromKey, "voice", existing.callId);
  endVoiceRoutingSession({
    sessionKey: fromKey,
    instanceId: existing.instanceId,
  });
  const merged: Record<string, unknown> = { ...existing.metadata };
  for (const [key, value] of Object.entries(params.metadataPatch ?? {})) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  const moved: VoiceSessionRecord = {
    ...existing,
    sessionKey: toKey,
    updatedAt: new Date().toISOString(),
    metadata: cleanMetadata(merged),
  };
  beginVoiceRoutingSession({
    sessionKey: toKey,
    instanceId: moved.instanceId,
  });
  return storeVoiceSession(moved);
}

/**
 * Keep the language `set_language` switched the live call to (`call-language.ts`, which checks the report): the
 * call's transcription language from now on, over the start's on a reconnect (`buildRecord`). Undefined when that
 * attempt is no longer the live one on the chat.
 */
export function switchVoiceSessionLanguage(
  call: Pick<VoiceSessionRecord, "sessionKey" | "instanceId">,
  language: string,
): VoiceSessionRecord | undefined {
  const existing = sessionsBySessionKey.get(call.sessionKey);
  if (!existing || existing.instanceId !== call.instanceId) {
    return undefined;
  }
  const updated: VoiceSessionRecord = {
    ...existing,
    sttLanguage: language,
    switchedLanguage: language,
    updatedAt: new Date().toISOString(),
  };
  return storeVoiceSession(updated);
}

export function endVoiceSession(input: VoiceSessionLookup): VoiceSessionRecord | undefined {
  const session = getVoiceSession(input);
  if (!session) {
    return undefined;
  }
  // New clients receive and propagate the per-attempt token. Once a session
  // declares that capability, do not let a delayed legacy cleanup carrying
  // only the stable chat/call locators end a newer attempt on the same chat.
  if (session.instanceIdRequired && !cleanString(input.instanceId)) {
    return undefined;
  }
  cancelVoiceSessionPreparationLease(session);
  sessionsBySessionKey.delete(session.sessionKey);
  sessionKeyByCallId.delete(session.callId);
  endVoiceRoutingSession({
    sessionKey: session.sessionKey,
    instanceId: session.instanceId,
  });
  detachSurface(session.sessionKey, "voice", session.callId);
  stopVoicePrime(session);
  return {
    ...session,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Arm a short lease for a newly prepared call. The browser has not yet proved
 * that voice-bot accepted it, so a lost RPC response must not leave voice mode
 * active forever. Voice-bot acknowledges the exact instance after its startup
 * validation succeeds; otherwise the lease ends the call and writes the off
 * marker through the same path as an explicit hang-up.
 */
export function armVoiceSessionPreparationLease(session: VoiceSessionRecord, delayMs = 120_000): void {
  const previousLease = preparationLeases.get(session.sessionKey);
  if (previousLease) {
    clearTimeout(previousLease.timer);
    preparationLeases.delete(session.sessionKey);
  }
  const timer = setTimeout(() => {
    const lease = preparationLeases.get(session.sessionKey);
    if (!lease || lease.instanceId !== session.instanceId) {
      return;
    }
    preparationLeases.delete(session.sessionKey);
    const ended = endVoiceSession({
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
    });
    if (ended) {
      recordVoiceCallEnded(ended);
    }
  }, delayMs);
  timer.unref?.();
  preparationLeases.set(session.sessionKey, {
    instanceId: session.instanceId,
    timer,
  });
}

/** Confirm voice-bot accepted this exact prepared call instance. */
export function acknowledgeVoiceSessionPreparation(input: VoiceSessionLookup): VoiceSessionRecord | undefined {
  const session = getVoiceSession(input);
  if (!session) {
    return undefined;
  }
  if (session.instanceIdRequired && !cleanString(input.instanceId)) {
    return undefined;
  }
  const lease = preparationLeases.get(session.sessionKey);
  if (!lease || lease.instanceId !== session.instanceId) {
    return session;
  }
  clearTimeout(lease.timer);
  preparationLeases.delete(session.sessionKey);
  return session;
}

/**
 * Stop the call's prime turn if it is still running. Every exit ends a call
 * here, so this is the one place a prime is stopped: the orb's hang-up or
 * failed start, the voice-bot's end over the tunnel, a lapsed lease, a phone
 * provider's webhook. Without it a call that ended in its first second left
 * its prime running for up to the runner's 90 s (#903).
 */
function stopVoicePrime(session: VoiceSessionRecord): void {
  const prime = voiceState.primesInFlight.get(session.sessionKey);
  if (!prime || prime.instanceId !== session.instanceId) {
    return;
  }
  voiceState.primesInFlight.delete(session.sessionKey);
  prime.controller.abort();
}

function cancelVoiceSessionPreparationLease(session: VoiceSessionRecord): void {
  const lease = preparationLeases.get(session.sessionKey);
  if (!lease || lease.instanceId !== session.instanceId) {
    return;
  }
  clearTimeout(lease.timer);
  preparationLeases.delete(session.sessionKey);
}

/** The browser call's block: it prepares the invisible prime turn. */
const BROWSER_CALL_INSTRUCTIONS =
  "Live voice mode is active. The channel-voice skill is force-loaded for this turn; " +
  "follow it now. " +
  "The caller has not spoken yet. Prepare for their first utterance without greeting, " +
  "using tools, or producing a user-visible reply.";

/**
 * Build the single typed entry used both as the visible start card and prime
 * input. One builder for every transport: the noun comes from
 * callNounForTransport, and a phone call (transport `telephony`) carries its
 * line, direction and numbers in the data, the shape settled in
 * private-repo/1p/plans/voice/details/telephony-bridge-log.md, plus its own instruction block
 * (see buildTelephonyCallInstructions for why it differs).
 */
export function buildVoiceCallStartedEntry(session: VoiceSessionRecord): VoiceCallSystemEntry {
  const starter = voiceCallStartedStarterData(session);
  const remote = remoteLiveVoiceOf(session);
  if (remote) {
    // One line: the channel skill it activates says the rest, on every turn
    // after, where the agent reads the call it was not on.
    return {
      type: "mode-change",
      severity: "info",
      text: `Remote live voice call started: ${remoteVoiceModelName(remote.provider)}${remote.model ? ` (${remote.model})` : ""} is talking with the operator, not the agent.`,
      rollupKey: "voice:call-state",
      modelContextLimit: 1,
      data: {
        source: "conversation-mode",
        surface: "voice",
        instanceId: session.instanceId,
        mode: "live-voice",
        enabled: true,
        event: "call-started",
        callId: session.callId,
        transport: session.transport,
        ...starter,
        remoteLiveVoice: remote,
        loadedSkills: [REMOTE_LIVE_VOICE_SKILL],
      },
      idempotencyKey: `voice-start:${session.instanceId}`,
    };
  }
  const telephony = buildTelephonyCallEntryData(session);
  return {
    type: "mode-change",
    severity: "info",
    text:
      `${callNounForTransport(session.transport)} started: replies on this session are now spoken aloud.\n\n` +
      "[e:INSTRUCTIONS]\n" +
      `${telephony ? buildTelephonyCallInstructions(telephony) : BROWSER_CALL_INSTRUCTIONS}\n` +
      "[/e:INSTRUCTIONS]",
    rollupKey: "voice:call-state",
    modelContextLimit: 1,
    data: {
      source: "conversation-mode",
      surface: "voice",
      instanceId: session.instanceId,
      mode: "live-voice",
      enabled: true,
      event: "call-started",
      callId: session.callId,
      transport: session.transport,
      ...starter,
      ...telephony,
    },
    // Scoped to instanceId, NOT callId: ending and restarting voice on the same
    // chat is a new prime, whilst a reconnect of the live instance is not.
    idempotencyKey: `voice-start:${session.instanceId}`,
  };
}

/**
 * Prime a newly-started call from its typed start entry. The runtime runner
 * appends the entry through its live SessionManager and continues from it, so a
 * fresh chat gets a transcript without a synthetic user message and an active
 * turn cannot fork the parent chain. The request key makes retries harmless.
 *
 * A remote live voice call (Fast voice) runs no turn, so it has no run id: the
 * provider's voice model talks with the operator and the agent is not on the
 * call, so the turn only ever answered `NO_REPLY`, a model call for nothing
 * (#822). Its start entry is written straight into the chat instead.
 */
export async function primeVoiceCall(session: VoiceSessionRecord): Promise<{ runId?: string }> {
  syncVoiceSurface(session);
  // The instance id is the routing lifecycle boundary. Calling prime again for
  // the same instance is a reconnect and preserves a model selected mid-call;
  // a fresh instance resets to the automatic voice route before its warm-up.
  beginVoiceRoutingSession({
    sessionKey: session.sessionKey,
    instanceId: session.instanceId,
  });
  const startedEntry = buildVoiceCallStartedEntry(session);
  try {
    if (remoteLiveVoiceOf(session)) {
      await openRemoteLiveVoiceCall(session, startedEntry);
      return {};
    }
    activateEntrySkills(session, startedEntry.data);
    const prime = { instanceId: session.instanceId, controller: new AbortController() };
    voiceState.primesInFlight.set(session.sessionKey, prime);
    try {
      return await runVoicePrime(
        {
          sessionKey: session.sessionKey,
          message: "Prepare the live voice call from its typed call-start entry.",
          deliver: false,
          idempotencyKey: `voice-prime:${session.instanceId}`,
          routing: { surface: "voice", voiceMode: true },
          inputSystemEntry: startedEntry,
          suppressAssistantDisplay: true,
        },
        { signal: prime.controller.signal },
      );
    } finally {
      if (voiceState.primesInFlight.get(session.sessionKey) === prime) {
        voiceState.primesInFlight.delete(session.sessionKey);
      }
    }
  } catch (error) {
    // A rejected prime never became a usable call. Do not leave its temporary
    // routing generation behind while the caller tears down the voice record.
    endVoiceRoutingSession({
      sessionKey: session.sessionKey,
      instanceId: session.instanceId,
    });
    throw error;
  }
}

/**
 * Open a remote live voice call's chat without a turn: make sure the chat
 * exists, pin the skill its start entry carries, and write that entry.
 *
 * The turn this replaces was also what gave a fresh chat its session entry and
 * transcript, and every line of the call is written into them
 * (`realtime-transcript.ts` refuses a line for a chat with no entry). So the
 * chat is made the way `chat.appendMessage` makes one, catalogue row included:
 * the turn's `session_start` wrote the chat's session id into that row, and a
 * row the call's first line creates has none, which `trash.move` refuses
 * (#835). A start entry that cannot be written does not stop the call: the
 * call's lines and its ended entry still land.
 */
async function openRemoteLiveVoiceCall(session: VoiceSessionRecord, startedEntry: VoiceCallSystemEntry): Promise<void> {
  const chat = await ensureAppendableSession(session.sessionKey);
  sessionIndexOnStart({
    sessionKey: session.sessionKey,
    sessionId: chat.sessionId,
    agentId: chat.agentId,
    playerOneSessionVersion: chat.playerOneSessionVersion,
  });
  activateEntrySkills(session, startedEntry.data);
  const appended = await appendSystemEntryInSessionLane({ sessionKey: session.sessionKey, ...startedEntry });
  if (!appended.ok) {
    logVoice.warn(
      `remote live voice call ${session.callId}: the call-started entry was not written: ${appended.error ?? "unknown error"}`,
    );
  }
}

/**
 * Record in the call's chat that the call never started, and why (#903).
 *
 * Most start failures are the browser's to see: the voice-bot refused the call
 * or could not be reached, or the audio socket did not open. It ends the call
 * with the reason, and this keeps that reason where the agent can read it, as a
 * typed entry: before, it lived only in the orb, which closes with the call, or
 * came back as a message in the operator's name. A new chat has no transcript
 * until its prime has run, and the call's end stops the prime, so the chat is
 * made first, the way a remote live voice call opens its chat. The entry is
 * queued in the chat's lane, ahead of the call-ended marker written after it.
 */
export async function recordVoiceCallStartFailed(session: VoiceSessionRecord, reason: string): Promise<void> {
  try {
    const chat = await ensureAppendableSession(session.sessionKey);
    sessionIndexOnStart({
      sessionKey: session.sessionKey,
      sessionId: chat.sessionId,
      agentId: chat.agentId,
      playerOneSessionVersion: chat.playerOneSessionVersion,
    });
  } catch (error) {
    logVoice.warn(
      `voice call ${session.callId}: the chat for its failed start could not be made: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  void appendSystemEntryInSessionLane({
    sessionKey: session.sessionKey,
    type: "system-notice",
    severity: "error",
    text: `${callNounForTransport(session.transport)} failed to start: ${reason}`,
    // The key the orb's other call errors use (`voice.event`), so they roll up together.
    rollupKey: "voice:error",
    data: {
      source: "voice",
      event: "error",
      stage: "start",
      callId: session.callId,
      instanceId: session.instanceId,
      transport: session.transport,
    },
    idempotencyKey: `voice-start-failed:${session.instanceId}`,
  })
    .then((result) => {
      if (!result.ok) {
        logVoice.warn(`voice call ${session.callId}: its failed start was not recorded: ${result.error ?? "unknown"}`);
      }
    })
    .catch((error: unknown) => {
      logVoice.warn(
        `voice call ${session.callId}: its failed start was not recorded: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
}

/**
 * Close the call in-stream so the model drops the speech rules for any text
 * continuation in the same session. Idempotent per call: the orb and the
 * voice-bot both signal end, and the first writer wins. Detaches the presence
 * record too (idempotent with endVoiceSession, whichever runs first).
 */
/**
 * Be told when a call ends, whichever exit ended it (the orb's hang-up, the
 * voice-bot, a lease, a phone provider's webhook). The listener runs once per
 * `recordVoiceCallEnded` and must not throw; the registry does not wait for it.
 */
export function onVoiceCallEnded(listener: (session: VoiceSessionRecord) => void): () => void {
  voiceState.endedListeners.add(listener);
  return () => {
    voiceState.endedListeners.delete(listener);
  };
}

export function recordVoiceCallEnded(
  session: VoiceSessionRecord,
  options?: {
    /** Why the call ended, for the card: `caller-hung-up`, `agent-hung-up`, `idle`, ... Absent for the browser's own exits. */
    outcome?: string;
    /** The provider's own end reason, verbatim, when its end-of-call event carried one (telephony). */
    providerReason?: string;
  },
): void {
  detachSurface(session.sessionKey, "voice", session.callId);
  for (const listener of voiceState.endedListeners) {
    try {
      listener(session);
    } catch {
      // A listener's failure is its own; the ended marker below still lands.
    }
  }
  // No skill to unpin: ending the call removes it from the registry
  // (endVoiceSession), so hasActiveVoiceCall goes false and the prompt builder
  // simply stops force-loading channel-voice on the next turn. A remote live
  // voice call's skill is the other way round: it stays, because the call's
  // lines stay in the chat, and the ended marker pins it again in case the
  // start's pin never landed.
  const remote = remoteLiveVoiceOf(session);
  const endedData: Record<string, unknown> = {
    source: "conversation-mode",
    surface: "voice",
    instanceId: session.instanceId,
    mode: "live-voice",
    enabled: false,
    event: "call-ended",
    callId: session.callId,
    transport: session.transport,
    ...(options?.outcome ? { outcome: options.outcome } : {}),
    ...(options?.providerReason ? { reason: options.providerReason } : {}),
    ...(remote ? { remoteLiveVoice: remote, loadedSkills: [REMOTE_LIVE_VOICE_SKILL] } : {}),
  };
  activateEntrySkills(session, endedData);
  const appendEndedMarker = () =>
    appendSystemEntryInSessionLane({
      sessionKey: session.sessionKey,
      text: remote
        ? `Remote live voice call ended: what ${remoteVoiceModelName(remote.provider)} and the operator said is saved above, for the agent to act on.`
        : `${callNounForTransport(session.transport)} ended: replies are written text again. The channel-voice speech rules no longer apply.`,
      type: "mode-change",
      severity: "info",
      rollupKey: "voice:call-state",
      modelContextLimit: 1,
      data: endedData,
      idempotencyKey: `voice-end:${session.instanceId}`,
    });

  // The append sits behind any in-flight speech turn on the same session lane.
  // If a call failed before its prime created a transcript, retry after the UI's
  // diagnostic turn. A newer active call cancels every stale retry.
  const retryKey = `${session.sessionKey}:${session.instanceId}`;
  if (endedMarkerRetries.has(retryKey)) {
    return;
  }
  endedMarkerRetries.set(retryKey, []);

  const clearRetries = () => {
    for (const timer of endedMarkerRetries.get(retryKey) ?? []) {
      clearTimeout(timer);
    }
    endedMarkerRetries.delete(retryKey);
  };
  const scheduleRetries = () => {
    const retryDelays = [1000, 3000, 10_000];
    const timers = retryDelays.map((delayMs, index) => {
      const timer = setTimeout(() => {
        if (getVoiceSession({ sessionKey: session.sessionKey })) {
          clearRetries();
          return;
        }
        void appendEndedMarker()
          .then((result) => {
            if (result.ok || index === retryDelays.length - 1) {
              clearRetries();
            }
          })
          .catch(() => {
            if (index === retryDelays.length - 1) {
              clearRetries();
            }
          });
      }, delayMs);
      timer.unref?.();
      return timer;
    });
    endedMarkerRetries.set(retryKey, timers);
  };

  void appendEndedMarker()
    .then((result) => {
      if (result.ok) {
        clearRetries();
      } else {
        scheduleRetries();
      }
    })
    .catch(scheduleRetries);
}

// The per-turn voice context line (formerly buildVoiceSessionContext) is
// now rendered by buildSurfaceContext in surface-presence.ts, fed by the
// attachment syncVoiceSurface maintains.
