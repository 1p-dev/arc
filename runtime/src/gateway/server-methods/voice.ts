import { createHmac } from "node:crypto";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { VOICE_CALL_PROVIDERS } from "../../canon/voice-speech-models.js";
import type { VoiceDetail } from "../../catalog/catalogue-format.js";
import {
  curatedCatalogueRevision,
  curatedDefaultFor,
  curatedKindDispatchId,
  curatedKindModel,
  curatedKindModels,
  curatedKindProviders,
  curatedKindSuccessor,
} from "../../catalog/curated-models.js";
/**
 * The voice chunk's runtime methods.
 *
 * `chat.mode` is the web UI's control for session-scoped conversation modes;
 * today the only mode is speak-back. Thirteen `voice.*` methods are the call
 * lifecycle, the credential surface, the provider voice list, the per-agent
 * config and the tunnel introspection. Those fourteen moved here from the
 * plugin with plugin-migration chunk 12, and every response and error shape is
 * carried over verbatim: the Voice settings page, the orb and
 * `ui/src/hooks/useSpeakBackMode.ts` read these payloads and distinguish these
 * error codes. `voice.models`, the model catalogue's voice models for the
 * Voice settings page, came later, and so did `voice.bot.start`, `.end` and
 * `.call`, which reach the voice-bot for the browser (#903).
 *
 * Two things the handlers no longer close over, and where they come from now:
 * the tunnel client is `getVoiceTunnelClient()`, one per process, created at
 * boot from the plugin's registrar; and `stateDir` is `resolvePlayerOneStateDir()`,
 * which is the very function the plugin passed in
 * (`api.runtime.state.resolveStateDir`, re-exported through `config/paths.ts`).
 *
 * The invisible prime that starts a call is NOT here. It needs
 * `api.runtime.subagent`, which only a plugin holds, so the plugin registers a
 * runner through `configureVoicePrimeRuntime` and the call registry keeps every
 * candidate until one works.
 *
 * Engram sessions are read-only through `chat.mode` for `action: "set"`; that
 * guard runs ahead of dispatch in `handleGatewayRequest` for core and plugin
 * methods alike, so it did not move with the handler.
 */
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { endVoiceBotCall, getVoiceBotCall, startVoiceBotCall } from "../../voice/bot-http.js";
import {
  getAgentVoiceConfig,
  getVoiceBotPublicUrl,
  hasVoiceBotUrl,
  setAgentVoiceConfig,
  type AgentVoiceConfig,
} from "../../voice/config.js";
import { getSpeakBackMode, setSpeakBackMode, SPEAK_BACK_MODE } from "../../voice/conversation-modes.js";
import {
  listProviderVoices,
  listVoiceCredentials,
  removeVoiceCredential,
  resolveVoiceCredentials,
  type VoiceCredentialRecord,
} from "../../voice/credentials.js";
import { resolveRealtimeVoiceSession } from "../../voice/realtime-mode.js";
import {
  armVoiceSessionPreparationLease,
  browserVoiceSession,
  endVoiceSession,
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  recordVoiceCallStartFailed,
  startVoiceSession,
} from "../../voice/sessions.js";
import { linkVoiceCredentialRef } from "../../voice/setup-tool.js";
import { getVoiceTunnelClient } from "../../voice/tunnel-runtime.js";
import { VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK } from "../../voice/tunnel.js";
import { defaultVoiceModelFor, liveCallSpeechModel } from "../../voice/voice-models.js";
import { checkElevenLabsVoicePlan } from "../../voice/voice-plan-check.js";
import { appendSystemEntry } from "../system-entry.js";
import type { GatewayRequestHandlers } from "./types.js";

const logVoice = createSubsystemLogger("voice");

/** The providers a live call can speak and listen with. */
const VOICE_PROVIDERS = VOICE_CALL_PROVIDERS;

/** The voice providers whose speech rows name `model` (a current row, a spelling or a superseded id). */
function speechProvidersForModel(model: string): string[] {
  const current = curatedKindProviders("speech", model).filter((provider) => VOICE_PROVIDERS.includes(provider));
  if (current.length > 0) {
    return current;
  }
  return VOICE_PROVIDERS.filter((provider) => curatedKindSuccessor("speech", provider, model) !== undefined);
}

/**
 * The voice providers a stored voice id belongs to: those whose speech rows
 * list it as a fixed voice, else, for an id no fixed list holds, those whose
 * voices come from the account's own library (a speech row with no list).
 */
function speechProvidersForVoice(voiceId: string): string[] {
  const listing = VOICE_PROVIDERS.filter((provider) =>
    curatedKindModels("speech", provider).some((row) => row.voices?.includes(voiceId)),
  );
  if (listing.length > 0) {
    return listing;
  }
  return VOICE_PROVIDERS.filter((provider) =>
    curatedKindModels("speech", provider).some((row) => row.voices === undefined),
  );
}

/** The voice purposes whose defaults `voice.models` reports. */
const VOICE_PURPOSES = ["speech", "narration", "transcription", "realtime-transcription", "realtime-voice"] as const;

type VoiceModelRow = {
  id: string;
  name: string;
  tagline?: string;
  voices?: string[];
  /** What the provider states about some of `voices` (gender, accent, description, use cases). */
  voiceDetails?: Record<string, VoiceDetail>;
  instructions?: true;
  realtime?: boolean;
};

function voiceModelRow(row: {
  id: string;
  name: string;
  tagline?: string;
  voices?: string[];
  voiceDetails?: Record<string, VoiceDetail>;
  instructions?: boolean;
  realtime?: boolean;
}): VoiceModelRow {
  return {
    id: row.id,
    name: row.name,
    ...(row.tagline ? { tagline: row.tagline } : {}),
    ...(row.voices ? { voices: [...row.voices] } : {}),
    ...(row.voiceDetails ? { voiceDetails: structuredClone(row.voiceDetails) } : {}),
    ...(row.instructions ? { instructions: true as const } : {}),
    ...(row.realtime === undefined ? {} : { realtime: row.realtime }),
  };
}

/**
 * What `voice.models` answers: for each voice provider, the model catalogue's
 * current speech, transcription and realtime rows (what the Voice settings
 * page lists) and its default for each voice purpose, read when asked, so the
 * page names no model of its own. It carries catalogue facts only, never
 * per-agent or per-account state: that is why it is a READ (method-scopes.ts),
 * and voice.test.ts pins its keys.
 */
export function voiceModelCatalogue(): {
  revision: number;
  providers: Record<
    string,
    {
      speech: VoiceModelRow[];
      transcription: VoiceModelRow[];
      realtime: VoiceModelRow[];
      defaults: Partial<Record<(typeof VOICE_PURPOSES)[number], string>>;
    }
  >;
} {
  return {
    revision: curatedCatalogueRevision(),
    providers: Object.fromEntries(
      VOICE_PROVIDERS.map((provider) => [
        provider,
        {
          speech: curatedKindModels("speech", provider).map(voiceModelRow),
          transcription: curatedKindModels("transcription", provider).map(voiceModelRow),
          realtime: curatedKindModels("realtime", provider).map(voiceModelRow),
          defaults: Object.fromEntries(
            VOICE_PURPOSES.flatMap((purpose) => {
              const id = curatedDefaultFor(provider, purpose);
              return id ? [[purpose, id]] : [];
            }),
          ),
        },
      ]),
    ),
  };
}

function inferConfiguredVoiceProvider(
  config: AgentVoiceConfig | null,
  credentials: VoiceCredentialRecord[], // secret-scan-ok: credential metadata type, not a secret
): string | undefined {
  const configured = config?.ttsProvider?.trim().toLowerCase();
  if (configured) {
    return configured;
  }

  // The catalogue says whose model or voice a stored one is.
  const model = config?.ttsModel?.trim() ?? "";
  const byModel = model ? speechProvidersForModel(model) : [];
  if (byModel.length === 1) {
    return byModel[0];
  }
  const voiceId = config?.ttsVoiceId?.trim().toLowerCase() ?? "";
  const byVoice = voiceId ? speechProvidersForVoice(voiceId) : [];
  if (byVoice.length === 1) {
    return byVoice[0];
  }

  const providers = [...new Set(credentials.map((credential) => credential.provider))];
  return providers.length === 1 ? providers[0] : undefined;
}

/**
 * Whether the account's plan lets an agent's own voice speak, for the Voice
 * pages: `{ refused: false }`, or the refusal with the operator's message.
 * Undefined when there is nothing to check (not an ElevenLabs voice, a
 * fast-voice agent, no key) or the check could not run.
 */
async function readAgentVoicePlan(
  config: AgentVoiceConfig,
  stateDir: string,
): Promise<{ refused: false } | { refused: true; voiceId: string; message: string } | undefined> {
  try {
    const voiceId = config.ttsVoiceId?.trim();
    const provider = inferConfiguredVoiceProvider(config, listVoiceCredentials(stateDir)); // secret-scan-ok: metadata only
    if (provider !== "elevenlabs" || !voiceId || config.realtimeMode === true) {
      return undefined;
    }
    const credentials = await resolveVoiceCredentials({ stateDir, ttsProvider: provider });
    if (!credentials.ttsApiKey) {
      return undefined;
    }
    const plan = await checkElevenLabsVoicePlan({
      apiKey: credentials.ttsApiKey, // secret-scan-ok: the resolved key passed through, not a literal
      baseUrl: credentials.ttsBaseUrl,
      voiceId,
      voiceName: config.ttsVoiceName,
    });
    return plan.refused ? { refused: true, voiceId: plan.voiceId, message: plan.message } : { refused: false };
  } catch {
    return undefined;
  }
}

/**
 * A speech or transcription model as the catalogue's current id for it, so a
 * stored superseded id runs on its successor.
 */
function modelToSend(
  kind: "speech" | "transcription",
  provider: string,
  model: string | undefined,
): string | undefined {
  return model ? curatedKindDispatchId(kind, provider, model) : undefined;
}

/**
 * The model a live call uses when the request and the agent name none: the
 * installation's live transcription or speech model for the provider
 * (`agents.defaults.voiceModels`), else the catalogue's.
 */
function defaultVoiceModel(provider: string, kind: "stt" | "tts"): string | undefined {
  return defaultVoiceModelFor(loadConfig(), kind === "stt" ? "realtimeTranscription" : "speech", provider);
}

/**
 * The transcription model a live call listens with. A live call streams, so
 * `model` is kept (as the catalogue's current id) only when it is one of the
 * provider's realtime rows. Anything else goes to the provider's live
 * transcription default: a file-only model, a superseded id whose successor
 * is file-only, or an id the catalogue does not know would open the socket
 * and never transcribe. Undefined when the provider has no live default.
 */
function liveTranscriptionModel(provider: string, model: string | undefined): string | undefined {
  const id = modelToSend("transcription", provider, model);
  const row = id ? curatedKindModel("transcription", provider, id) : undefined;
  if (row?.realtime) {
    return row.id;
  }
  const fallback = defaultVoiceModel(provider, "stt");
  if (id && fallback) {
    logVoice.warn(`voice.session.start: ${provider} model ${id} cannot stream; listening with ${fallback}`);
  }
  return fallback;
}

/**
 * Connect to the shared voice-bot if VOICE_BOT_URL + a runtime token are
 * configured, and register every `voice.*` runtime method:
 *   - session lifecycle: voice.session.start / .get / .end
 *   - the voice-bot's side of a call, for the browser: voice.bot.start / .end / .call
 *   - credentials: voice.credential.upsert / .list / .remove
 *   - provider: voice.provider.listVoices
 *   - models: voice.models (the model catalogue's voice models)
 *   - per-agent config: voice.config.get / .set
 *   - tunnel introspection: voice.tunnel.status / .ping
 *
 * The tunnel client lives on the process-wide slot `voice/tunnel-slot.ts`
 * holds (Symbol.for("player-one.voice.tunnel-client")), because the plugin loader
 * evaluates its modules more than once; without the guard we'd open one
 * tunnel per evaluation. It was `globalThis.__voiceTunnelClient` before
 * chunk 12; a reader still on that key sees nothing (chunk 22's F1).
 *
 * All handlers depend on `stateDir` (where credentials and per-agent voice
 * config are persisted), so it's passed in rather than re-resolved.
 */

// Voice call events as in-line system transcript entries. The orb (and in
// future the voice-bot via the tunnel) reports errors, drops, and
// interruptions here instead of injecting fake user messages that trigger
// diagnosis runs mid-call. Entries are durable, render as SystemNoticeCards
// when the UI chooses to show them, and remain available to the agent.
const VOICE_EVENT_SHAPES: Record<string, { severity: "info" | "warn" | "error"; defaultText: string }> = {
  // Call-level failure (transport, TTS/STT, voice-bot).
  error: { severity: "error", defaultText: "Voice call error." },
  // The voice LLM produced no speakable output.
  "no-response": {
    severity: "error",
    defaultText: "Voice call: the model produced no spoken response.",
  },
  // The voice connection dropped and recovered mid-call.
  reconnected: {
    severity: "warn",
    defaultText: "Voice call connection dropped and reconnected.",
  },
  // Caller interrupted the assistant. The voice runtime can also provide
  // immediate interruption context; this entry preserves it for later turns.
  interrupted: {
    severity: "info",
    defaultText: "Caller interrupted the assistant.",
  },
};

const readVoiceParam = (params: any, ...keys: string[]): unknown => {
  for (const key of keys) {
    const value = params?.[key];
    if (value !== undefined && value !== null && value !== "") {
      return value;
    }
  }
  return undefined;
};

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The call's voice tokens, both good for five minutes. `voiceTokenV2` is this
 * gateway's own, signed by its tunnel over the gateway id, the agent and the
 * chat: the voice-bot takes that one for a gateway that announced it on its
 * tunnel. `voiceToken` is the older HMAC over the chat keyed by the shared
 * `VOICE_AUTH_SECRET`; it is still sent, so a voice-bot that predates the
 * signed token keeps accepting the call. Empty when there is neither a tunnel
 * nor a secret.
 */
function mintVoiceTokens(
  session: { agentId: string; sessionKey: string },
  tunnel: { signStart: (start: { agentId: string; sessionKey: string; expires: number }) => string } | null | undefined,
): { voiceExpires?: number; voiceToken?: string; voiceTokenV2?: string } {
  const secret = process.env.VOICE_AUTH_SECRET?.trim();
  if (!session.sessionKey || (!secret && !tunnel)) {
    return {};
  }
  const voiceExpires = Math.floor(Date.now() / 1000) + 300;
  return {
    voiceExpires,
    ...(secret
      ? { voiceToken: createHmac("sha256", secret).update(`${session.sessionKey}:${voiceExpires}`).digest("hex") }
      : {}),
    ...(tunnel
      ? {
          voiceTokenV2: tunnel.signStart({
            agentId: session.agentId,
            sessionKey: session.sessionKey,
            expires: voiceExpires,
          }),
        }
      : {}),
  };
}

/** The call a `voice.bot.*` or `voice.session.*` request names. */
function voiceSessionLookup(params: unknown): { sessionKey?: string; callId?: string; instanceId?: string } {
  return {
    sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
    callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
    instanceId: readVoiceParam(params, "instanceId", "instance_id") as string | undefined,
  };
}

export const voiceHandlers: GatewayRequestHandlers = {
  "chat.mode": async ({ params, respond }) => {
    try {
      const sessionKey = trimmed(params?.sessionKey);
      const agentId = trimmed(params?.agentId);
      const mode = trimmed(params?.mode);
      const action = trimmed(params?.action);

      if (!sessionKey || !agentId || mode !== SPEAK_BACK_MODE) {
        return respond(false, undefined, {
          code: "chat_mode_invalid",
          message: `Provide sessionKey, agentId, and mode (${SPEAK_BACK_MODE}).`,
        });
      }

      if (action === "get") {
        return respond(true, {
          mode,
          ...getSpeakBackMode(agentId, sessionKey),
        });
      }

      if (action !== "set" || typeof params?.enabled !== "boolean") {
        return respond(false, undefined, {
          code: "chat_mode_action_invalid",
          message: "Use action get, or action set with enabled true or false.",
        });
      }

      // Verbatim from the plugin handler, empty string included: an empty
      // activationId reaches `setSpeakBackMode` as "" and its own cleaner turns
      // that into undefined. Collapsing it here would be the same answer by a
      // different route, and a move is not the place to take that shortcut.
      const rawActivationId = params?.activationId;
      const result = await setSpeakBackMode({
        agentId,
        sessionKey,
        enabled: params.enabled,
        activationId: typeof rawActivationId === "string" ? rawActivationId.trim() : undefined,
      });
      respond(true, { mode, ...result });
    } catch (error) {
      respond(false, undefined, {
        code: "chat_mode_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.session.start": async ({ params, respond }) => {
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    try {
      // Load per-agent voice defaults (from voice_setup tool's set_voice action).
      const requestAgentId = (readVoiceParam(params, "agentId", "agent_id") as string | undefined) || "main";
      // A start against a sessionKey the registry already holds is a
      // reconnect of the live call, not a new one -- no call-started entry.
      const requestedSessionKey = readVoiceParam(params, "sessionKey", "session_key") as string | undefined;
      const preexistingCall = requestedSessionKey ? getVoiceSession({ sessionKey: requestedSessionKey }) : undefined;
      const agentVoice = getAgentVoiceConfig(requestAgentId, stateDir);
      const availableCredentials = listVoiceCredentials(stateDir); // secret-scan-ok: metadata only
      // Fast voice: the agent's own switch, while OpenAI is connected for
      // voice. The whole call then runs on OpenAI Realtime, so both speech
      // directions are OpenAI whatever the agent's usual voice is.
      const realtime = await resolveRealtimeVoiceSession({
        agentId: requestAgentId,
        sessionKey: requestedSessionKey,
        agentVoice,
        credentials: availableCredentials,
      });
      // Helper: use request value, fall back to agent config, then undefined.
      const withDefault = (requestVal: string | undefined, configVal: string | undefined) =>
        requestVal || configVal || undefined;

      // Resolve providers up-front so we can drop incompatible per-agent
      // stored values (e.g. an ElevenLabs voice ID when the active session
      // is using OpenAI TTS).
      const requestSttProvider = readVoiceParam(params, "sttProvider", "stt_provider") as string | undefined;
      const requestTtsProvider = readVoiceParam(params, "ttsProvider", "tts_provider") as string | undefined;
      const inferredProvider = inferConfiguredVoiceProvider(agentVoice, availableCredentials);
      const resolvedTtsProvider = realtime
        ? "openai"
        : (requestTtsProvider || agentVoice?.ttsProvider || inferredProvider || "").toLowerCase();
      const resolvedSttProvider = realtime
        ? "openai"
        : (
            requestSttProvider ||
            agentVoice?.sttProvider ||
            resolvedTtsProvider ||
            inferredProvider ||
            ""
          ).toLowerCase();
      const storedSttProvider = (agentVoice?.sttProvider || "").toLowerCase();
      const storedTtsProvider = (agentVoice?.ttsProvider || "").toLowerCase();
      const sttProviderMatchesStored = !storedSttProvider || storedSttProvider === resolvedSttProvider;
      const ttsProviderMatchesStored = !storedTtsProvider || storedTtsProvider === resolvedTtsProvider;

      if (!resolvedSttProvider || !resolvedTtsProvider) {
        throw new Error(
          "Voice provider setup is incomplete. Choose OpenAI or ElevenLabs for this agent, then try again.",
        );
      }

      // The models: the request's, else the agent's stored one on the same
      // provider, else the catalogue's default, each sent as the catalogue's
      // current id, and the transcription model only if it streams. A
      // fast-voice call takes OpenAI's defaults: the request's and the
      // agent's models may name the agent's usual provider. A call never
      // starts without both, so the voice-bot never has to pick one.
      const sttModel = liveTranscriptionModel(
        resolvedSttProvider,
        realtime
          ? defaultVoiceModel(resolvedSttProvider, "stt")
          : withDefault(
              readVoiceParam(params, "sttModel", "stt_model") as string | undefined,
              (sttProviderMatchesStored ? agentVoice?.sttModel : undefined) ??
                defaultVoiceModel(resolvedSttProvider, "stt"),
            ),
      );
      // A live call streams its replies, so it speaks with a row the
      // provider's live-call socket serves (liveCallSpeechModel), the same
      // way it listens only with a model that streams.
      const liveSpeech = liveCallSpeechModel(
        loadConfig(),
        resolvedTtsProvider,
        realtime
          ? undefined
          : withDefault(
              readVoiceParam(params, "ttsModel", "tts_model") as string | undefined,
              ttsProviderMatchesStored ? agentVoice?.ttsModel : undefined,
            ),
      );
      const ttsModel = liveSpeech.model;
      if (liveSpeech.unfit) {
        logVoice.warn(
          `voice.session.start: ${resolvedTtsProvider} model ${liveSpeech.unfit} is not served on the live-call socket; ` +
            (ttsModel ? `speaking with ${ttsModel}` : "no speech model of the provider is"),
        );
      }
      if (!sttModel) {
        throw new Error(
          `The model catalogue has no ${resolvedSttProvider} live transcription model. Choose another speech-to-text provider for this agent with voice_setup, then try again.`,
        );
      }
      if (!ttsModel) {
        throw new Error(
          liveSpeech.unfit
            ? `No ${resolvedTtsProvider} speech model in the model catalogue can speak on a live call. Choose another speech provider for this agent with voice_setup, then try again.`
            : `The model catalogue has no ${resolvedTtsProvider} speech model. Set one for this agent with voice_setup, then try again.`,
        );
      }
      // The speech-to-speech model: the one a fast-voice call runs on, and on
      // any other call whose two directions are one provider's, the one it
      // could. Only `realtimeMode`, the agent's switch, runs a call on it (#821).
      const realtimeModel = realtime
        ? realtime.model
        : resolvedSttProvider === resolvedTtsProvider
          ? defaultVoiceModelFor(loadConfig(), "realtimeVoice", resolvedSttProvider)
          : undefined;

      const requestedSttCredentialId = readVoiceParam(params, "sttCredentialId", "stt_credential_id") as
        | string
        | undefined;
      const requestedTtsCredentialId = readVoiceParam(params, "ttsCredentialId", "tts_credential_id") as
        | string
        | undefined;
      // Resolve before registering the live call. A missing or stale provider
      // key must fail as an ordinary start error, not leave voice mode active
      // and crash later after the browser WebSocket has opened.
      const runtime = await resolveVoiceCredentials({
        stateDir,
        sttProvider: resolvedSttProvider,
        ttsProvider: resolvedTtsProvider,
        // A fast-voice call uses the OpenAI voice key, whatever the request named.
        sttCredentialId: realtime ? undefined : requestedSttCredentialId,
        ttsCredentialId: realtime ? undefined : requestedTtsCredentialId,
      });

      // A fast-voice call's own cues ("connecting", "go ahead") speak in
      // the Realtime voice, so the call sounds like one voice throughout.
      let ttsVoiceId = realtime
        ? realtime.voice
        : withDefault(
            readVoiceParam(params, "ttsVoiceId", "tts_voice_id", "voiceId", "voice_id") as string | undefined,
            ttsProviderMatchesStored ? agentVoice?.ttsVoiceId : undefined,
          );
      // An ElevenLabs plan that refuses the voice through the API gives the
      // call's streaming socket no audio and no error, so the call would be
      // silent. Speak with the house voice instead and say why in the log; the
      // Voice pages tell the operator (voice-plan-check.ts).
      if (!realtime && resolvedTtsProvider === "elevenlabs" && ttsVoiceId && runtime.ttsApiKey) {
        const plan = await checkElevenLabsVoicePlan({
          apiKey: runtime.ttsApiKey, // secret-scan-ok: the resolved key passed through, not a literal
          baseUrl: runtime.ttsBaseUrl,
          voiceId: ttsVoiceId,
          voiceName: ttsProviderMatchesStored ? agentVoice?.ttsVoiceName : undefined,
        });
        if (plan.refused) {
          if (!plan.fallbackVoiceId) {
            logVoice.warn(
              `voice.session.start: the ElevenLabs plan (${plan.tier}) refuses voice ${ttsVoiceId} (${plan.category}) and it is the house voice; not starting the call`,
            );
            throw new Error(plan.message);
          }
          logVoice.warn(
            `voice.session.start: the ElevenLabs plan (${plan.tier}) refuses voice ${ttsVoiceId} (${plan.category}) through the API; agent=${requestAgentId} speaks this call with ${plan.fallbackVoiceId}`,
          );
          ttsVoiceId = plan.fallbackVoiceId;
        }
      }

      const supportsPreparationAck = Boolean(
        getVoiceTunnelClient()?.supportsCapability?.(VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK),
      );
      const session = startVoiceSession({
        agentId: requestAgentId,
        callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
        instanceId: readVoiceParam(params, "instanceId", "instance_id") as string | undefined,
        instanceIdRequired: supportsPreparationAck,
        sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
        transport: readVoiceParam(params, "transport") as string | undefined,
        sttProvider: resolvedSttProvider,
        sttModel,
        sttLanguage: withDefault(
          readVoiceParam(params, "sttLanguage", "stt_language") as string | undefined,
          agentVoice?.sttLanguage,
        ),
        sttCredentialId: runtime.sttCredentialId,
        ttsProvider: resolvedTtsProvider,
        ttsModel,
        ttsVoiceId,
        ttsInstructions: withDefault(
          readVoiceParam(params, "ttsInstructions", "tts_instructions") as string | undefined,
          ttsProviderMatchesStored ? agentVoice?.ttsInstructions : undefined,
        ),
        ttsSpeed: (() => {
          const v = readVoiceParam(params, "ttsSpeed", "tts_speed");
          if (v != null) {
            return Number(v);
          }
          return ttsProviderMatchesStored ? (agentVoice?.ttsSpeed ?? undefined) : undefined;
        })(),
        ttsCredentialId: runtime.ttsCredentialId,
        realtimeModel,
        ...(realtime
          ? {
              realtimeMode: true,
              // The remote voice model is named after the provider it runs on.
              realtimeProvider: resolvedSttProvider,
              realtimeVoice: realtime.voice,
              realtimeInstructions: realtime.instructions,
            }
          : {}),
        metadata:
          params?.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
            ? (params.metadata as Record<string, unknown>)
            : undefined,
      });
      logVoice.info(
        `voice.session.start ${session.sessionKey} agent=${session.agentId}${session.realtimeMode ? ` realtime=${session.realtimeModel}` : ""}`,
      );

      // New UI clients defer the prime until their pending chat-model settings
      // have been applied to this newly-created session. Compatibility callers
      // prime here. Either path uses the typed call-start entry itself as the
      // invisible provider turn; reconnects keep the same idempotency key.
      if (!preexistingCall) {
        const deferPrime = readVoiceParam(params, "deferPrime", "defer_prime") === true;
        if (!deferPrime) {
          try {
            await primeVoiceCall(session);
          } catch (error) {
            endVoiceSession({
              sessionKey: session.sessionKey,
              callId: session.callId,
              instanceId: session.instanceId,
            });
            throw error;
          }
        }
        if (supportsPreparationAck) {
          armVoiceSessionPreparationLease(session);
        }
      }

      // No voice token and no tunnel id: `voice.bot.start` starts the call on
      // the voice-bot from here, so neither leaves the server (#903). The
      // public URL is what the browser opens the call's audio socket under.
      respond(true, {
        session: browserVoiceSession(session),
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
        voiceBotUrl: getVoiceBotPublicUrl(),
      });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_session_start_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.session.prime": async ({ params, respond }) => {
    try {
      const lookup = {
        sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
        callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
        instanceId: readVoiceParam(params, "instanceId", "instance_id") as string | undefined,
      };
      if (!lookup.sessionKey && !lookup.callId) {
        return respond(false, undefined, {
          code: "voice_session_missing_locator",
          message: "Provide sessionKey or callId.",
        });
      }
      const session = getVoiceSession(lookup);
      if (!session) {
        return respond(false, undefined, {
          code: "voice_session_not_found",
          message: "Voice session not found or replaced by a newer call.",
        });
      }
      const result = await primeVoiceCall(session);
      respond(true, {
        runId: result.runId,
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
      });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_session_prime_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.session.get": async ({ params, respond }) => {
    const lookup = {
      sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
      callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
      instanceId: readVoiceParam(params, "instanceId", "instance_id") as string | undefined,
    };
    if (!lookup.sessionKey && !lookup.callId) {
      return respond(false, undefined, {
        code: "voice_session_missing_locator",
        message: "Provide sessionKey or callId.",
      });
    }

    const session = getVoiceSession(lookup);
    if (!session) {
      return respond(false, undefined, {
        code: "voice_session_not_found",
        message: "Voice session not found.",
      });
    }

    respond(true, {
      session,
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
    });
  },

  "voice.session.end": async ({ params, respond }) => {
    const lookup = {
      sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
      callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
      instanceId: readVoiceParam(params, "instanceId", "instance_id") as string | undefined,
    };
    if (!lookup.sessionKey && !lookup.callId) {
      return respond(false, undefined, {
        code: "voice_session_missing_locator",
        message: "Provide sessionKey or callId.",
      });
    }

    // Why the call never started, when the browser ends it for that: the
    // voice-bot refused or could not be reached, or the audio socket did not
    // open. Recorded in the call's chat for the agent, as a typed entry rather
    // than words in the operator's name (#903).
    const startFailure = trimmed(readVoiceParam(params, "startFailure", "start_failure")).slice(0, 2000);

    const session = endVoiceSession(lookup);
    if (!session) {
      return respond(false, undefined, {
        code: "voice_session_not_found",
        message: "Voice session not found.",
      });
    }

    logVoice.info(
      `voice.session.end ${session.sessionKey} agent=${session.agentId}${startFailure ? " start-failed" : ""}`,
    );

    if (startFailure) {
      await recordVoiceCallStartFailed(session, startFailure);
    }

    // Close the call in-stream so the model drops the speech rules for any
    // text continuation in the same session.
    recordVoiceCallEnded(session);

    respond(true, {
      session,
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
    });
  },

  /**
   * Start the prepared call on the voice-bot, on the browser's behalf, and
   * answer with the voice-bot's session id and audio socket path. The browser
   * then opens only that `wss:` socket: an https request from the page to the
   * voice-bot's own host is refused by the UI's `connect-src` wherever that host
   * is another origin, as on every Kubernetes tenant (#903). The body is built
   * here from the registry, so the browser names only the call.
   */
  "voice.bot.start": async ({ params, respond }) => {
    const lookup = voiceSessionLookup(params);
    if (!lookup.sessionKey && !lookup.callId) {
      return respond(false, undefined, {
        code: "voice_session_missing_locator",
        message: "Provide sessionKey or callId.",
      });
    }
    const session = getVoiceSession(lookup);
    if (!session) {
      return respond(false, undefined, {
        code: "voice_session_not_found",
        message: "Voice session not found or replaced by a newer call.",
      });
    }
    try {
      const tunnel = getVoiceTunnelClient();
      const gatewayId = tunnel?.getGatewayId();
      const started = await startVoiceBotCall({
        ...browserVoiceSession(session),
        ...(gatewayId ? { gatewayId } : {}),
        ...mintVoiceTokens(session, tunnel),
        // The voice-bot greets a call that resumes a conversation with a short cue.
        ...(params?.resumed === true ? { resumed: true } : {}),
      });
      logVoice.info(`voice.bot.start ${session.sessionKey} voiceBotSession=${started.sessionId}`);
      respond(true, {
        sessionId: started.sessionId,
        sessionKey: started.sessionKey ?? session.sessionKey,
        callId: started.callId ?? session.callId,
        instanceId: started.instanceId ?? session.instanceId,
        wsUrl: started.wsUrl,
        ...(started.session ? { session: started.session } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logVoice.warn(`voice.bot.start ${session.sessionKey} failed: ${message}`);
      respond(false, undefined, { code: "voice_bot_start_error", message });
    }
  },

  /**
   * End a call on the voice-bot, on the browser's behalf (#903). With
   * `endGatewaySession: false` only the voice-bot's attempt is discarded, so a
   * reconnect does not end the call it is recovering.
   */
  "voice.bot.end": async ({ params, respond }) => {
    const lookup = voiceSessionLookup(params);
    const sessionId = trimmed(readVoiceParam(params, "sessionId", "session_id"));
    if (!sessionId && !lookup.sessionKey && !lookup.callId) {
      return respond(false, undefined, {
        code: "voice_session_missing_locator",
        message: "Provide sessionId, sessionKey or callId.",
      });
    }
    const endGatewaySession = readVoiceParam(params, "endGatewaySession", "end_gateway_session") !== false;
    try {
      const ended = await endVoiceBotCall({
        ...(sessionId ? { sessionId } : {}),
        ...(lookup.sessionKey ? { sessionKey: lookup.sessionKey } : {}),
        ...(lookup.callId ? { callId: lookup.callId } : {}),
        ...(lookup.instanceId ? { instanceId: lookup.instanceId } : {}),
        endGatewaySession,
      });
      respond(true, ended);
    } catch (error) {
      respond(false, undefined, {
        code: "voice_bot_end_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  /** The voice-bot's view of a call, for the Voice Harness page's status panel (#903). */
  "voice.bot.call": async ({ params, respond }) => {
    const callId = trimmed(readVoiceParam(params, "callId", "call_id"));
    if (!callId) {
      return respond(false, undefined, { code: "voice_session_missing_locator", message: "Provide callId." });
    }
    try {
      // The voice-bot shows a call only to a caller naming one of its own ids;
      // this runtime holds the call's instance id.
      const call = await getVoiceBotCall(callId, getVoiceSession({ callId })?.instanceId);
      if (!call) {
        return respond(false, undefined, { code: "voice_session_not_found", message: "Voice session not found." });
      }
      respond(true, call);
    } catch (error) {
      respond(false, undefined, {
        code: "voice_bot_call_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.event": async ({ params, respond }) => {
    try {
      const sessionKey = readVoiceParam(params, "sessionKey", "session_key") as string | undefined;
      const event = readVoiceParam(params, "event") as string | undefined;
      const shape = event ? VOICE_EVENT_SHAPES[event] : undefined;
      if (!sessionKey || !shape) {
        return respond(false, undefined, {
          code: "voice_event_invalid",
          message: `Provide sessionKey and event (${Object.keys(VOICE_EVENT_SHAPES).join(", ")}).`,
        });
      }
      const rawText = readVoiceParam(params, "text") as string | undefined;
      const text = (rawText ?? "").trim().slice(0, 2000) || shape.defaultText;
      const extraData =
        params?.data && typeof params.data === "object" && !Array.isArray(params.data)
          ? (params.data as Record<string, unknown>)
          : {};
      const result = appendSystemEntry({
        sessionKey,
        type: "system-notice",
        severity: shape.severity,
        text,
        rollupKey: `voice:${event}`,
        data: { source: "voice", event, ...extraData },
        idempotencyKey:
          (readVoiceParam(params, "idempotencyKey", "idempotency_key") as string | undefined) ?? undefined,
      });
      if (!result.ok) {
        return respond(false, undefined, {
          code: "voice_event_append_failed",
          message: result.error ?? "failed to append system entry",
        });
      }
      logVoice.info(`voice.event ${event} ${sessionKey}`);
      respond(true, { ok: true, messageId: result.messageId });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_event_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.credential.upsert": async ({ params, respond }) => {
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    try {
      if (
        params?.apiKey !== undefined ||
        params?.api_key !== undefined ||
        params?.token !== undefined ||
        params?.key !== undefined ||
        params?.secret !== undefined
      ) {
        respond(false, undefined, {
          code: "raw_credential_rejected",
          message: "Raw voice credentials are forbidden. Use credentialRef from secure browser capture.",
        });
        return;
      }
      const result = await linkVoiceCredentialRef(
        {
          provider: params?.provider,
          credentialRef: params?.credentialRef ?? params?.credential_ref,
          projectId: (params?.projectId ?? params?.project_id) as string | undefined,
        },
        {
          stateDir,
        },
      );
      respond(true, { ...result, kind: "shared", source: "profile" });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_credential_upsert_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.credential.list": async ({ respond }) => {
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    try {
      respond(true, {
        credentials: listVoiceCredentials(stateDir),
      });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_credential_list_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.credential.remove": async ({ params, respond }) => {
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    try {
      const removed = await removeVoiceCredential(
        stateDir,
        params?.credentialId ?? params?.credential_id,
        logVoice,
        (params?.projectId ?? params?.project_id) as string | undefined,
      );
      if (!removed) {
        respond(false, undefined, {
          code: "voice_credential_not_found",
          message: "Voice credential not found.",
        });
        return;
      }
      respond(true, { removed: true });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_credential_remove_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.provider.listVoices": async ({ params, respond }) => {
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    try {
      const voices = await listProviderVoices({
        stateDir,
        provider: params?.provider,
        credentialId: params?.credentialId ?? params?.credential_id,
      });
      respond(true, { voices });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_provider_list_voices_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.models": ({ respond }) => {
    respond(true, voiceModelCatalogue());
  },

  "voice.config.get": async ({ params, respond }) => {
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    const agentId = (params?.agentId ?? params?.agent_id ?? "main") as string;
    const config = getAgentVoiceConfig(agentId, stateDir) || {};
    // The Voice pages ask (`checkPlan`) whether the account's plan lets this
    // voice speak; nothing else pays for the two provider reads.
    const voicePlan = params?.checkPlan === true ? await readAgentVoicePlan(config, stateDir) : undefined;
    respond(true, {
      agentId,
      config,
      voiceEnabled: hasVoiceBotUrl(),
      ...(voicePlan ? { voicePlan } : {}),
    });
  },

  "voice.tunnel.status": async ({ params: _params, respond }) => {
    const voiceTunnelClient = getVoiceTunnelClient();
    if (!voiceTunnelClient) {
      respond(true, { configured: false, connected: false, reason: "VOICE_BOT_URL not set" });
      return;
    }
    respond(true, voiceTunnelClient.status());
  },

  "voice.tunnel.ping": async ({ params: _params, respond }) => {
    const voiceTunnelClient = getVoiceTunnelClient();
    if (!voiceTunnelClient) {
      respond(false, undefined, { code: "tunnel_not_configured", message: "VOICE_BOT_URL not set" });
      return;
    }
    if (!voiceTunnelClient.isConnected()) {
      respond(false, undefined, { code: "tunnel_disconnected", message: "Tunnel is not connected to voice-bot" });
      return;
    }
    try {
      const ms = await voiceTunnelClient.ping();
      respond(true, { ok: true, latencyMs: ms });
    } catch (err) {
      respond(false, undefined, {
        code: "tunnel_ping_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  },

  "voice.config.set": async ({ params, respond }) => {
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    try {
      const agentId = (params?.agentId ?? params?.agent_id ?? "main") as string;
      const patch = params?.config ?? params?.patch ?? {};
      const updated = setAgentVoiceConfig(agentId, patch, stateDir);
      respond(true, { agentId, config: updated });
    } catch (error) {
      respond(false, undefined, {
        code: "VOICE_CONFIG_SET_FAILED",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
