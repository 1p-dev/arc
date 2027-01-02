import { describeNotInPool } from "../../agents/providers/provider-access-message.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import {
  VOICE_CALL_PROVIDERS,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_CONTEXT,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE,
  VOICE_TUNNEL_CAPABILITY_VOICE_RESUME,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_TOOLS,
} from "../../canon/voice-speech-models.js";
import type { VoiceDetail } from "../../catalog/catalogue-format.js";
import { curatedCatalogueRevision, curatedDefaultFor, curatedKindModels } from "../../catalog/curated-models.js";
/**
 * The voice chunk's runtime methods.
 *
 * `chat.mode` is the web UI's control for session-scoped conversation modes;
 * today the only mode is speak-back. The `voice.*` methods are the call
 * lifecycle, the voice providers' connections, the provider voice list, the
 * per-agent config and the tunnel introspection; most moved here from the
 * plugin with plugin-migration chunk 12, and their response and error shapes
 * are what the Voice settings page, the orb and
 * `ui/src/hooks/useSpeakBackMode.ts` read. Voice keeps no key of its own: a
 * call takes each provider's key from its connection (voice/connection.ts;
 * plan one-provider-connection, phase 6), and `voice.connections` says which
 * voice providers can serve. `voice.models`, the model catalogue's voice models for the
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
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { isVoiceSessionKey } from "../../sessions/session-key-utils.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { resolveOperatorIdForClient } from "../../sidebar/operator-participation.js";
import { endVoiceBotCall, getVoiceBotCall, startVoiceBotCall } from "../../voice/bot-http.js";
import { voiceCallStarterOrigin } from "../../voice/call-starter-origin.js";
import { stricterTurnUseContext, voiceCallTurnContext } from "../../voice/call-turn-context.js";
import {
  getAgentVoiceConfig,
  getVoiceBotPublicUrl,
  hasVoiceBotUrl,
  setAgentVoiceConfig,
  type AgentVoiceConfig,
} from "../../voice/config.js";
import { connectionCuesForStart } from "../../voice/connection-cues.js";
import {
  connectedVoiceProviders,
  resolveVoiceCallConnections,
  resolveVoiceConnection,
  VoiceConnectionError,
  voiceConnectionStatuses,
  type VoiceConnectionStatus,
} from "../../voice/connection.js";
import { getSpeakBackMode, setSpeakBackMode, SPEAK_BACK_MODE } from "../../voice/conversation-modes.js";
import { voiceLanguageTag } from "../../voice/language-tag.js";
import { TELEPHONY_TRANSPORT } from "../../voice/live-session-origin.js";
import {
  voiceCallNotInPoolMessage,
  voiceCallOwnVoiceNotInPoolMessage,
  voicePoolLackOf,
} from "../../voice/not-in-pool-refusal.js";
import { followVoiceLists, hasOwnSpeakingVoice, staleOnProviderChange } from "../../voice/own-voice.js";
import { listProviderVoices } from "../../voice/provider-voices.js";
import { resolveRealtimeVoiceSession } from "../../voice/realtime-mode.js";
import {
  type CallRouteQuestion,
  chainedCallProvider,
  inferredOwnSpeechProvider,
  resolveCallRoute,
} from "../../voice/resolver/call.js";
import { logCallRoute, VOICE_ROUTE_EVENT } from "../../voice/resolver/log.js";
import { realtimeCallChoice, realtimeWithOptions } from "../../voice/resolver/realtime.js";
import {
  armVoiceSessionPreparationLease,
  browserVoiceSession,
  buildVoiceSessionKey,
  endVoiceSession,
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  recordVoiceCallStartFailed,
  startVoiceSession,
} from "../../voice/sessions.js";
import { VoiceStartRefusedError } from "../../voice/start-refusal.js";
import { getVoiceTunnelClient } from "../../voice/tunnel-runtime.js";
import { VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK } from "../../voice/tunnel.js";
import { callTurnEndSilenceMs } from "../../voice/turn-end.js";
import { liveCallSpeechForVoiceBot } from "../../voice/voice-models.js";
import { checkElevenLabsVoicePlan } from "../../voice/voice-plan-check.js";
import { isOwnerVisibilityClient } from "../owner-failure-visibility.js";
import { appendSystemEntry } from "../system-entry.js";
import {
  isInternalGatewayRuntimeCaller,
  isInternalLoopbackToolCaller,
  isOwnerOperatorCaller,
} from "./agent-config-writer.js";
import { resolveNewCallPoolId, resolveNewChatPoolId } from "./new-chat-pool.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { resolveCallerTurnUseContext, resolveDictationTurnUseContext } from "./voice-dictation.js";

const logVoice = createSubsystemLogger("voice");

/** The call-start line's event name, the voice resolver's for every answer: voice/resolver/log.ts. */
export const VOICE_CALL_ROUTE_EVENT = VOICE_ROUTE_EVENT;

/** Whether the connected voice-bot announced `capability` on the tunnel. */
function connectedVoiceBotSupports(capability: string): boolean {
  return Boolean(getVoiceTunnelClient()?.supportsCapability?.(capability));
}

/** The providers a live call can speak and listen with. */
const VOICE_PROVIDERS = VOICE_CALL_PROVIDERS;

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

/**
 * The voice resolver's answer for every voice function of an agent, for `voice.config.get` with `route`; undefined
 * when it cannot be read, so the agent's voice settings still answer (the pages draw no route then).
 */
async function readVoiceRoute(agentId: string, config: AgentVoiceConfig, turnContext: TurnUseContext) {
  try {
    const { explainAgentVoice } = await import("../../voice/resolver/explain.js");
    // In the turn it is read for, so every list is the one that turn's account pool gives.
    return runInTurnUseScope(turnContext, () => explainAgentVoice(agentId, { agentVoice: config, turnContext }));
  } catch (error) {
    logVoice.warn(
      `voice.config.get: no route for agent=${agentId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * The providers an agent's Realtime with can name now, each with the realtime model a call there runs on, its voices
 * and the one this agent's call would speak with (the voice resolver's `realtimeWithOptions`); undefined when they
 * cannot be read, so the voice settings still answer.
 */
function readRealtimeWithOptions(agentVoice: AgentVoiceConfig, turnContext: TurnUseContext) {
  try {
    return runInTurnUseScope(turnContext, () =>
      realtimeWithOptions(
        loadConfig(),
        agentVoice,
        connectedVoiceProviders({ turnContext }),
        connectedVoiceBotSupports,
      ),
    );
  } catch (error) {
    logVoice.warn(
      `voice.config.get: no Realtime with options: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * Whether the account's plan lets an agent's own voice speak, for the Voice
 * pages: `{ refused: false }`, or the refusal with the operator's message.
 * Undefined when there is nothing to check (not an ElevenLabs voice, a
 * fast-voice agent, ElevenLabs not connected) or the check could not run.
 */
async function readAgentVoicePlan(
  config: AgentVoiceConfig,
  turnContext: TurnUseContext,
): Promise<{ refused: false } | { refused: true; voiceId: string; message: string } | undefined> {
  try {
    const voiceId = config.ttsVoiceId?.trim();
    const provider = runInTurnUseScope(turnContext, () =>
      chainedCallProvider(config, connectedVoiceProviders({ turnContext })),
    );
    // A call that runs realtime speaks with the Realtime voice; one whose mode is realtime with no row that can serve
    // runs chained on this voice, so its plan is checked.
    if (
      provider !== "elevenlabs" ||
      !voiceId ||
      realtimeCallChoice(
        loadConfig(),
        config,
        connectedVoiceProviders({ turnContext }),
        undefined,
        connectedVoiceBotSupports,
        turnContext,
      )
    ) {
      return undefined;
    }
    const connection = await resolveVoiceConnection(provider, { turnContext });
    const plan = await checkElevenLabsVoicePlan({
      apiKey: connection.apiKey, // secret-scan-ok: the connection's key passed through, not a literal
      baseUrl: connection.baseUrl,
      voiceId,
      voiceName: config.ttsVoiceName,
    });
    return plan.refused ? { refused: true, voiceId: plan.voiceId, message: plan.message } : { refused: false };
  } catch {
    return undefined;
  }
}

/**
 * Connect to the shared voice-bot if VOICE_BOT_URL + a runtime token are
 * configured, and register every `voice.*` runtime method:
 *   - session lifecycle: voice.session.start / .get / .end
 *   - the voice-bot's side of a call, for the browser: voice.bot.start / .end / .call
 *   - connections: voice.connections (each voice provider's connection)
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
 * The per-agent voice config is persisted under `stateDir`.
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
 * The call's start proof, good for five minutes: this gateway's own signature,
 * made by its tunnel with the credential the voice-bot checked it by, over the
 * gateway id, the agent, the chat and the expiry. The voice-bot starts a call
 * on nothing else, and only while this gateway's tunnel is connected. Empty
 * without a tunnel, which leaves nothing to sign with; the voice-bot then
 * refuses the start and says the tunnel is not connected.
 */
function signVoiceBotStart(
  session: { agentId: string; sessionKey: string },
  tunnel: { signStart: (start: { agentId: string; sessionKey: string; expires: number }) => string } | null | undefined,
): { voiceExpires?: number; voiceTokenV2?: string } {
  if (!session.sessionKey || !tunnel) {
    return {};
  }
  const voiceExpires = Math.floor(Date.now() / 1000) + 300;
  return {
    voiceExpires,
    voiceTokenV2: tunnel.signStart({
      agentId: session.agentId,
      sessionKey: session.sessionKey,
      expires: voiceExpires,
    }),
  };
}

/** The call a `voice.bot.*` or `voice.session.*` request names. */
/**
 * The operator's call runs as the owner: the chat its start or prime made is stamped as a chat
 * the operator typed in is (`voice-call-owner-authority.ts`). Never stops the call.
 */
async function stampCallOwner(sessionKey: string, scopes: readonly string[] | null | undefined): Promise<void> {
  if (!scopes?.length) {
    return;
  }
  try {
    // Loaded on first use: the session store it writes is not something the rest of this module needs.
    const { stampCallOwnerAuthority } = await import("../voice-call-owner-authority.js");
    await stampCallOwnerAuthority({ sessionKey, scopes });
  } catch (error) {
    logVoice.warn(
      `voice call ${sessionKey}: owner stamp failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function readIsNewVoiceSessionRow(sessionKey: string): Promise<boolean> {
  if (!isVoiceSessionKey(sessionKey)) {
    return false;
  }
  try {
    const { hasExistingVoiceSessionRow } = await import("../voice-call-owner-authority.js");
    return !hasExistingVoiceSessionRow(sessionKey);
  } catch {
    return false;
  }
}

async function stampNewBrowserVoiceOrigin(params: {
  sessionKey: string;
  origin: MessageOrigin;
  isNewRow: boolean;
  transport?: string;
}): Promise<void> {
  if (!params.isNewRow) {
    return;
  }
  try {
    const { stampVoiceSessionOrigin } = await import("../voice-call-owner-authority.js");
    await stampVoiceSessionOrigin(params);
  } catch (error) {
    logVoice.warn(
      `voice call ${params.sessionKey}: origin stamp failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** A phone call runs on its phone line: a client neither joins it nor starts another call in its chat. */
function refuseStartOnPhoneCall(live: { transport: string } | undefined): void {
  if (live?.transport.trim().toLowerCase() === TELEPHONY_TRANSPORT) {
    throw new VoiceStartRefusedError("A phone call is live in this chat. Start a voice call here once it has ended.");
  }
}

function voiceSessionLookup(params: unknown): { sessionKey?: string; callId?: string; instanceId?: string } {
  return {
    sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
    callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
    instanceId: readVoiceParam(params, "instanceId", "instance_id") as string | undefined,
  };
}

/**
 * The turn a call from this connection is, in the chat it names, or in the new chat it opens when it names none: that
 * chat is not stored yet, so its account pool is read from what it will be made with (the picked pool, the project it is
 * filed under, its agent). The call button's check and the call's start both ask this, so they agree.
 */
function callTurnUseContext(params: {
  client: GatewayRequestHandlerOptions["client"];
  request: Record<string, unknown> | undefined;
  agentId: string;
}): TurnUseContext {
  const { client, request, agentId } = params;
  const sessionKey = trimmed(readVoiceParam(request, "sessionKey", "session_key")) || undefined;
  const poolId = trimmed(readVoiceParam(request, "poolId", "pool_id")) || undefined;
  const projectId = trimmed(readVoiceParam(request, "projectId", "project_id")) || undefined;
  const config = loadConfig();
  if (sessionKey) {
    // A pool picked for a chat with a key of its own is stored by its first message, not by a call: only its project counts.
    const newChatPoolId = resolveNewChatPoolId({ client, sessionKey, poolId: undefined, projectId, config });
    return resolveDictationTurnUseContext({ client, sessionKey, agentId, newChatPoolId });
  }
  const turn = resolveDictationTurnUseContext({ client, agentId });
  if (turn.poolId) {
    return turn;
  }
  const callId = trimmed(readVoiceParam(request, "callId", "call_id"));
  const newCallPoolId = resolveNewCallPoolId({
    client,
    agentId,
    ...(callId ? { sessionKey: buildVoiceSessionKey(agentId, callId) } : {}),
    poolId,
    projectId,
    config,
  });
  return newCallPoolId ? { ...turn, poolId: newCallPoolId } : turn;
}

export const voiceHandlers: GatewayRequestHandlers = {
  "chat.mode": async ({ params, respond, client }) => {
    try {
      const sessionKey = trimmed(params?.sessionKey);
      const agentId = trimmed(params?.agentId);
      const mode = trimmed(params?.mode);
      const action = trimmed(params?.action);

      if (action === "set" && client && !isOwnerOperatorCaller(client)) {
        return respond(false, undefined, {
          code: "owner_only",
          message: "Only an owner connection may change chat mode.",
        });
      }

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

  "voice.session.start": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may start a voice session.",
      });
    }
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    try {
      // Load per-agent voice defaults (from voice_setup tool's set_voice action).
      const requestAgentId = trimmed(readVoiceParam(params, "agentId", "agent_id")) || "main";
      // A start against a sessionKey the registry already holds is a
      // reconnect of the live call, not a new one -- no call-started entry.
      // One that names only the call's id reconnects that call when it is in its own voice chat; the registry refuses
      // it for a call in any other chat.
      const namedSessionKey = trimmed(readVoiceParam(params, "sessionKey", "session_key")) || undefined;
      const namedCallId = trimmed(readVoiceParam(params, "callId", "call_id")) || undefined;
      const readLiveCall = () =>
        namedSessionKey
          ? getVoiceSession({ sessionKey: namedSessionKey })
          : namedCallId
            ? getVoiceSession({ callId: namedCallId })
            : undefined;
      const refuseIfPhoneCall = (live: { transport: string } | undefined) => {
        refuseStartOnPhoneCall(live);
        if (namedSessionKey && namedCallId) {
          refuseStartOnPhoneCall(getVoiceSession({ callId: namedCallId }));
        }
        if (!namedSessionKey && namedCallId) {
          refuseStartOnPhoneCall(getVoiceSession({ sessionKey: buildVoiceSessionKey(requestAgentId, namedCallId) }));
        }
      };
      const preexistingCall = readLiveCall();
      refuseIfPhoneCall(preexistingCall);
      const requestedSessionKey = namedSessionKey || preexistingCall?.sessionKey;
      const agentVoice = getAgentVoiceConfig(requestAgentId, stateDir);
      // The turn the call is, for the accounts it may use (T-1207): this connection's, in the chat it names, the
      // chat-path reader dictation uses (#1033); a reconnect never widens the registered call's (`voiceCallTurnContext`).
      // A call that opens a new chat is judged by that chat's account pool.
      const callerTurn = callTurnUseContext({ client, request: params, agentId: requestAgentId });
      const callTurn = preexistingCall
        ? stricterTurnUseContext(callerTurn, voiceCallTurnContext(preexistingCall))
        : callerTurn;
      // Helper: use request value, fall back to agent config, then undefined.
      const withDefault = (requestVal: string | undefined, configVal: string | undefined) =>
        requestVal || configVal || undefined;
      // The call's language: its transcription's, its instructions' and its opening's. A reconnect of a call
      // set_language switched keeps that language over this one (buildRecord, call-language.ts).
      const sttLanguage = withDefault(
        voiceLanguageTag(readVoiceParam(params, "sttLanguage", "stt_language")),
        voiceLanguageTag(agentVoice?.sttLanguage),
      );
      // The voice providers whose connection can serve voice now.
      // An account the call's turn may not use is not connected for it, so the lists pass to the next provider.
      const connected = connectedVoiceProviders({ turnContext: callTurn });
      // Fast voice: the agent's own switch, while OpenAI is connected. The
      // whole call then runs on OpenAI Realtime, so both speech directions are
      // OpenAI whatever the agent's usual voice is.
      const realtime = await resolveRealtimeVoiceSession({
        agentId: requestAgentId,
        sessionKey: requestedSessionKey,
        agentVoice,
        connectedProviders: connected,
        toolsSupported: connectedVoiceBotSupports(VOICE_TUNNEL_CAPABILITY_FAST_VOICE_TOOLS),
        contextSupported: connectedVoiceBotSupports(VOICE_TUNNEL_CAPABILITY_FAST_VOICE_CONTEXT),
        endCallSupported: connectedVoiceBotSupports(VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL),
        updatesSupported: connectedVoiceBotSupports(VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE),
        languageSupported: connectedVoiceBotSupports(VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE),
        callLanguage: sttLanguage,
        // Which providers' realtime models the voice bot runs (OpenAI's, and xAI's when it announces realtime-xai-v1).
        supports: connectedVoiceBotSupports,
        turnContext: callTurn,
        // A call started in a chat that has turns is given its recent part.
        ...(requestedSessionKey
          ? {
              readRecentChat: async () =>
                (await import("../voice-recent-chat.js")).readRecentChatForVoice(requestedSessionKey, {
                  // A phone call never gets here: it is refused above.
                  ownerVisibility: isOwnerVisibilityClient(client),
                }),
            }
          : {}),
      });
      // What the voice bot says while the call connects, a chained call's as a Fast voice call's: a new call's cues in
      // its language, and none on a reconnect of the live call, whose caller heard them when it first connected (ARC,
      // 2026-11-17). A voice bot that predates them says its own English cues on every connection, as before.
      const connectionCues = connectionCuesForStart({ reconnecting: preexistingCall, realtime, language: sttLanguage });

      // What the call listens, speaks and converses with, the models and the voice, and the account use of each
      // direction: the voice resolver's answer (voice/resolver/call.ts). A reconnect stays on the providers its call
      // started on: the list is read for a new call only. Read in the call's turn, so its chat's account pool orders and
      // judges the providers.
      const routeQuestion: CallRouteQuestion = {
        agentId: requestAgentId,
        request: {
          sttProvider: readVoiceParam(params, "sttProvider", "stt_provider") as string | undefined,
          ttsProvider: readVoiceParam(params, "ttsProvider", "tts_provider") as string | undefined,
          sttModel: readVoiceParam(params, "sttModel", "stt_model") as string | undefined,
          ttsModel: readVoiceParam(params, "ttsModel", "tts_model") as string | undefined,
          ttsVoiceId: readVoiceParam(params, "ttsVoiceId", "tts_voice_id", "voiceId", "voice_id") as string | undefined,
          sttCredentialId: readVoiceParam(params, "sttCredentialId", "stt_credential_id") as string | undefined,
          ttsCredentialId: readVoiceParam(params, "ttsCredentialId", "tts_credential_id") as string | undefined,
        },
        call: preexistingCall,
        ...(realtime
          ? {
              realtime: {
                provider: realtime.provider,
                model: realtime.model,
                voice: realtime.voice,
                decidedBy: realtime.decidedBy,
                ...(realtime.passedBy ? { passedBy: realtime.passedBy } : {}),
              },
            }
          : {}),
        agentVoice,
        connected,
      };
      const route = runInTurnUseScope(callTurn, () =>
        resolveCallRoute(routeQuestion, { cfg: loadConfig(), supports: connectedVoiceBotSupports }),
      );
      const resolvedTtsProvider = route.chosen.tts.provider;
      const resolvedSttProvider = route.chosen.stt.provider;
      const ttsProviderMatchesStored = route.matchesStored.tts;
      if (route.listen?.unfit) {
        logVoice.warn(
          `voice.session.start: ${resolvedSttProvider} model ${route.listen.unfit} cannot stream; listening with ${route.listen.model}`,
        );
      }
      if (route.speech?.unfit) {
        logVoice.warn(
          `voice.session.start: ${resolvedTtsProvider} model ${route.speech.unfit} is not served on a socket the voice-bot speaks; ` +
            (route.speech.model ? `speaking with ${route.speech.model}` : "no speech model of the provider is"),
        );
      }
      if (route.refusal) {
        throw new VoiceStartRefusedError(route.refusal.message);
      }
      const sttModel = route.listen?.model;
      const ttsModel = route.speech?.model;
      const realtimeModel = route.realtimeModel;

      // Resolve before registering the live call. A provider whose connection
      // cannot serve must fail as an ordinary start error, with the seam's
      // sentence naming the Accounts page, not leave voice mode active and
      // crash later after the browser WebSocket has opened.
      const { stt, tts } = await resolveVoiceCallConnections({
        sttProvider: resolvedSttProvider,
        ttsProvider: resolvedTtsProvider,
        sttUse: route.sttUse,
        ttsUse: route.ttsUse,
        sttCredentialId: route.sttCredentialId,
        ttsCredentialId: route.ttsCredentialId,
        turnContext: callTurn,
      }).catch((error: unknown) => {
        if (error instanceof VoiceConnectionError) {
          const findInPoolReason = (statuses: readonly VoiceConnectionStatus[]) =>
            statuses.find(
              (status): status is Extract<VoiceConnectionStatus, { connected: false }> =>
                !status.connected &&
                status.reason !== "not-connected" &&
                (status.reason !== "not-in-pool" || Boolean(status.lacksKind)),
            );
          if (error.reason === "not-in-pool") {
            if (error.lacksKind) {
              throw new VoiceStartRefusedError(
                describeNotInPool({
                  provider: error.provider,
                  ...(error.poolName ? { poolName: error.poolName } : {}),
                  outside: callTurn.outside,
                  lacksKind: true,
                }),
              );
            }
            const isOwnVoiceProvider =
              (route.chosen.tts.decidedBy === "agent" && error.provider === resolvedTtsProvider) ||
              (route.chosen.stt.decidedBy === "agent" && error.provider === resolvedSttProvider);
            if (connected.length > 0) {
              throw new VoiceStartRefusedError(
                isOwnVoiceProvider
                  ? voiceCallOwnVoiceNotInPoolMessage(error.provider, error.poolName)
                  : describeNotInPool({
                      provider: error.provider,
                      ...(error.poolName ? { poolName: error.poolName } : {}),
                      outside: callTurn.outside,
                    }),
              );
            }
            const inPoolReason = findInPoolReason(voiceConnectionStatuses({ turnContext: callTurn }));
            if (inPoolReason) {
              throw new VoiceStartRefusedError(
                isOwnVoiceProvider
                  ? voiceCallOwnVoiceNotInPoolMessage(error.provider, error.poolName)
                  : inPoolReason.message,
              );
            }
            throw new VoiceStartRefusedError(voiceCallNotInPoolMessage(error.poolName));
          }
          // With no voice provider able to serve, the lists still name their first row, which may have no account at all
          // while another provider's accounts sit outside the chat's pool or rest in it: give that reason.
          if (connected.length === 0 && error.reason === "not-connected") {
            const statuses = voiceConnectionStatuses({ turnContext: callTurn });
            const poolLack = voicePoolLackOf(statuses);
            if (poolLack) {
              throw new VoiceStartRefusedError(voiceCallNotInPoolMessage(poolLack.poolName));
            }
            const inPoolReason = findInPoolReason(statuses);
            if (inPoolReason) {
              throw new VoiceStartRefusedError(inPoolReason.message);
            }
          }
        }
        throw error;
      });

      // The resolver's voice; a fast-voice call's own cues speak in the Realtime voice.
      let ttsVoiceId = route.ttsVoiceId;
      // An ElevenLabs plan that refuses the voice through the API gives the
      // call's streaming socket no audio and no error, so the call would be
      // silent. Speak with the house voice instead and say why in the log; the
      // Voice pages tell the operator (voice-plan-check.ts).
      if (!realtime && resolvedTtsProvider === "elevenlabs" && ttsVoiceId && tts) {
        const plan = await checkElevenLabsVoicePlan({
          apiKey: tts.apiKey, // secret-scan-ok: the connection's key passed through, not a literal
          baseUrl: tts.baseUrl,
          voiceId: ttsVoiceId,
          voiceName: ttsProviderMatchesStored ? agentVoice?.ttsVoiceName : undefined,
        });
        if (plan.refused) {
          if (!plan.fallbackVoiceId) {
            logVoice.warn(
              `voice.session.start: the ElevenLabs plan (${plan.tier}) refuses voice ${ttsVoiceId} (${plan.category}) and it is the house voice; not starting the call`,
            );
            throw new VoiceStartRefusedError(plan.message);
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
      const startedByOrigin = voiceCallStarterOrigin(client);
      const startedByOperatorId =
        startedByOrigin === "operator" ? (resolveOperatorIdForClient(client) ?? undefined) : undefined;
      // One may have come in while this start was prepared. The answer would then carry the phone call's ids, and the
      // browser ends the call it was given when its own start fails.
      refuseIfPhoneCall(readLiveCall());
      const session = startVoiceSession({
        // Who started the call, from this connection (`voice/call-starter-origin.ts`), never the request body.
        startedByOrigin,
        ...(startedByOperatorId ? { startedByOperatorId } : {}),
        agentId: requestAgentId,
        callId: namedCallId,
        instanceId: readVoiceParam(params, "instanceId", "instance_id") as string | undefined,
        instanceIdRequired: supportsPreparationAck,
        // After a reconnect mid-reply this voice-bot asks for the rest itself and speaks it (voice-resume.ts).
        ...(!realtime && connectedVoiceBotSupports(VOICE_TUNNEL_CAPABILITY_VOICE_RESUME) ? { voiceResume: true } : {}),
        sessionKey: namedSessionKey,
        transport: readVoiceParam(params, "transport") as string | undefined,
        sttProvider: resolvedSttProvider,
        sttModel,
        sttLanguage,
        sttCredentialId: stt?.profileId,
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
        ...(route.speech?.socket ? { ttsSocket: route.speech.socket } : {}),
        ttsCredentialId: tts?.profileId,
        // The installation's pause before the caller's turn ends (Chat settings > Voice > All agents).
        turnEndSilenceMs: callTurnEndSilenceMs(loadConfig()),
        realtimeModel,
        ...(realtime
          ? {
              realtimeMode: true,
              // The remote voice model is named after the provider it runs on.
              realtimeProvider: resolvedSttProvider,
              realtimeVoice: realtime.voice,
              realtimeInstructions: realtime.instructions,
              realtimeTools: realtime.tools,
              ...(realtime.opening ? { realtimeOpening: realtime.opening } : {}),
              ...(realtime.context ? { realtimeContext: realtime.context } : {}),
            }
          : {}),
        // Apart from the realtime fields: a reconnect of a Fast voice call says nothing even when this start resolved
        // no realtime session, since the record keeps the mode the call started with.
        ...(connectionCues ? { connectionCues } : {}),
        metadata:
          params?.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
            ? (params.metadata as Record<string, unknown>)
            : undefined,
        // The phone fields are the phone code's: the registry keeps the live call's own at the write.
        fromClient: true,
      });
      // Check whether the resolved `:voice:` row is brand-new BEFORE returning the key to the client (and before
      // `assignInitialSessionProject` or `primeVoiceCall`): VoiceOrb patches pending settings before
      // `voice.session.prime`, and a request omitting `sessionKey` can still name an existing `:voice:` row via
      // `callId`.
      if (!preexistingCall && (await readIsNewVoiceSessionRow(session.sessionKey))) {
        session.startedOnNewRow = true;
      }
      // The call's line, once per start (voice/resolver/log.ts).
      logCallRoute({
        sessionKey: session.sessionKey,
        agentId: session.agentId,
        answer: route.answer,
        voice: session.ttsVoiceId,
        accounts: { stt: stt?.profileId, tts: tts?.profileId },
      });

      // A new call's chat belongs to the project it was started from (Frank,
      // 2026-11-16): the browser sends the sidebar's project, and the chat is
      // filed there before its first entry, as a new text chat is. A chat that
      // has started keeps its own project, and a call sent no project (All
      // projects, an older browser) stays in Default, as before. Filing never
      // stops the call.
      const projectId = readVoiceParam(params, "projectId", "project_id");
      if (!preexistingCall && typeof projectId === "string" && projectId.trim()) {
        try {
          const { assignInitialSessionProject } = await import("../../sessions/session-project-change.js");
          await assignInitialSessionProject(session.sessionKey, projectId.trim());
        } catch (error) {
          logVoice.info(
            `voice.session.start ${session.sessionKey} not filed in its project: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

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
          await stampNewBrowserVoiceOrigin({
            sessionKey: session.sessionKey,
            origin: session.startedByOrigin ?? "api",
            isNewRow: session.startedOnNewRow === true,
            transport: session.transport,
          });
          await stampCallOwner(session.sessionKey, client?.connect?.scopes);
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
      const message = error instanceof Error ? error.message : String(error);
      // The web app shows a refusal's own words. Anything else is unexpected, so it says only that something went wrong.
      const refused = error instanceof VoiceStartRefusedError || error instanceof VoiceConnectionError;
      if (!refused) {
        logVoice.warn(`voice.session.start failed: ${message}`);
      }
      respond(false, undefined, {
        code: refused ? "voice_session_start_refused" : "voice_session_start_error",
        message,
      });
    }
  },

  "voice.session.prime": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may prime a voice session.",
      });
    }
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
      await stampNewBrowserVoiceOrigin({
        sessionKey: session.sessionKey,
        origin: session.startedByOrigin ?? "api",
        isNewRow: session.startedOnNewRow === true,
        transport: session.transport,
      });
      await stampCallOwner(session.sessionKey, client?.connect?.scopes);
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

    // The browser's view: never the Realtime instructions, tools or chat context.
    respond(true, {
      session: browserVoiceSession(session),
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
    });
  },

  "voice.session.end": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may end a voice session.",
      });
    }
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
      session: browserVoiceSession(session),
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
  "voice.bot.start": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may start a voice-bot call.",
      });
    }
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
    if (session.transport === TELEPHONY_TRANSPORT) {
      return respond(false, undefined, {
        code: "voice_bot_start_forbidden",
        message: "Phone calls run on their phone line, not on the voice service.",
      });
    }
    if (session.startedByOrigin === "operator" && voiceCallStarterOrigin(client) !== "operator") {
      return respond(false, undefined, {
        code: "voice_bot_start_forbidden",
        message: "Only an owner connection may start this call on the voice service.",
      });
    }
    try {
      const tunnel = getVoiceTunnelClient();
      const gatewayId = tunnel?.getGatewayId();
      // The voice-bot may have changed since the call was prepared: one that
      // does not speak the call's socket is sent a model it can speak.
      const respoken = liveCallSpeechForVoiceBot(loadConfig(), session, connectedVoiceBotSupports);
      if (respoken) {
        logVoice.warn(
          `voice.bot.start ${session.sessionKey}: the voice-bot does not speak ${session.ttsSocket}; ` +
            `speaking with ${respoken.ttsModel} instead of ${session.ttsModel}`,
        );
      }
      const started = await startVoiceBotCall({
        ...browserVoiceSession(session),
        ...respoken,
        ...(gatewayId ? { gatewayId } : {}),
        ...signVoiceBotStart(session, tunnel),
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
  "voice.bot.end": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may end a voice-bot call.",
      });
    }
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
  "voice.bot.call": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may inspect a voice-bot call.",
      });
    }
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

  "voice.event": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection or internal runtime caller may record voice events.",
      });
    }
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
      // A reconnect that cut the agent off mid-reply asks for the turn that continues it (`resume: true`). The
      // gateway starts it on a typed entry (voice-resume.ts), so nothing appears in the chat as the operator's words.
      let resume: string | undefined;
      if (event === "reconnected" && params?.resume === true) {
        try {
          const { startVoiceResume } = await import("../../voice/voice-resume.js");
          resume = await startVoiceResume({
            sessionKey,
            callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
            instanceId: readVoiceParam(params, "instanceId", "instance_id") as string | undefined,
            attempt: typeof extraData.attempt === "number" ? extraData.attempt : undefined,
          });
        } catch (error) {
          resume = "failed";
          logVoice.warn(
            `voice.event reconnected ${sessionKey}: the resume turn did not start: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        logVoice.info(`voice.event reconnected ${sessionKey} resume=${resume}`);
      }
      respond(true, { ok: true, messageId: result.messageId, ...(resume ? { resume } : {}) });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_event_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  /**
   * Each voice provider's connection, for the Voice pages and the orb: connected,
   * with whether it takes live calls (a connection with an endpoint of its own
   * takes none, and says why), or the provider access seam's reason and the
   * sentence naming the Accounts page. A provider is connected there, once, for
   * every kind of model it offers.
   */
  "voice.connections": async ({ params, respond, client }) => {
    try {
      // What this connection's turn may use: the operator's own page sees its accounts as they serve it. A call button
      // names its chat (`sessionKey`), or the agent of the new chat the call opens (`agentId`, with the pool and project
      // picked for it), so the answer is that chat's pool's, as the call's start reads it.
      const sessionKey = trimmed(readVoiceParam(params, "sessionKey", "session_key"));
      const agentId = trimmed(readVoiceParam(params, "agentId", "agent_id"));
      respond(true, {
        providers: voiceConnectionStatuses({
          turnContext:
            !sessionKey && agentId
              ? callTurnUseContext({ client, request: params, agentId })
              : resolveDictationTurnUseContext({ client, ...(sessionKey ? { sessionKey } : {}) }),
        }),
      });
    } catch (error) {
      respond(false, undefined, {
        code: "voice_connections_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  "voice.provider.listVoices": async ({ params, respond, client }) => {
    try {
      const voices = await listProviderVoices({
        provider: params?.provider,
        turnContext: resolveDictationTurnUseContext({ client }),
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

  "voice.config.get": async ({ params, respond, client }) => {
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    const agentId = (params?.agentId ?? params?.agent_id ?? "main") as string;
    const config = getAgentVoiceConfig(agentId, stateDir) || {};
    // What this connection's turn may use (T-1207).
    // An in-process call (the `models` tool's `voice` read) names its calling session and live run; only an owner connection may.
    const pageTurn = resolveCallerTurnUseContext({
      client,
      callerSessionKey: params?.callerSessionKey,
      callerRunId: params?.callerRunId,
      agentId,
    });
    // The Voice pages ask (`checkPlan`) whether the account's plan lets this
    // voice speak; nothing else pays for the two provider reads.
    const voicePlan = params?.checkPlan === true ? await readAgentVoicePlan(config, pageTurn) : undefined;
    // `route` asks the voice resolver what each voice function takes for this agent and the level that decides it
    // (the Voice Models tabs name the agents that bypass a list; the agent's voice page; the `models` tool's `voice`
    // read).
    const route = params?.route === true ? await readVoiceRoute(agentId, config, pageTurn) : undefined;
    // `realtimeWith` asks what the agent's Realtime with can name now (its control on the agent's voice page).
    const realtimeWith = params?.realtimeWith === true ? readRealtimeWithOptions(config, pageTurn) : undefined;
    respond(true, {
      agentId,
      config,
      // A voice of its own takes some use off the Voice Models lists (own-voice.ts): the panel's choice reads it.
      ownVoice: hasOwnSpeakingVoice(config),
      voiceEnabled: hasVoiceBotUrl(),
      ...(voicePlan ? { voicePlan } : {}),
      ...(route ? { route } : {}),
      ...(realtimeWith ? { realtimeWith } : {}),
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

  "voice.tunnel.ping": async ({ params: _params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may ping the voice tunnel.",
      });
    }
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

  "voice.config.set": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      return respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may update voice configuration.",
      });
    }
    // The plugin passed this in; `api.runtime.state.resolveStateDir` IS this
    // call, re-exported through `config/paths.ts`, so the value is unchanged.
    const stateDir = resolvePlayerOneStateDir();
    try {
      const agentId = (params?.agentId ?? params?.agent_id ?? "main") as string;
      // "Follow the voice lists": the agent's own provider, voice and model pins go, and nothing else is written.
      const patch = (params?.config ?? params?.patch ?? {}) as Partial<AgentVoiceConfig>;
      // A voice moved to another provider drops the models and the name stored for the one it left.
      const stored = getAgentVoiceConfig(agentId, stateDir);
      const stale =
        params?.followLists === true
          ? []
          : [
              ...staleOnProviderChange(
                stored,
                patch,
                inferredOwnSpeechProvider(stored, () =>
                  connectedVoiceProviders({ turnContext: resolveDictationTurnUseContext({ client, agentId }) }),
                ),
              ),
              // The call mode takes the place of the older Fast voice switch: a file written with it keeps one of them.
              ...(patch.callMode && stored?.realtimeMode !== undefined ? (["realtimeMode"] as const) : []),
              // A null call mode clears the agent's own, so the installation's decides (the Fast voice switch off).
              ...((patch as Record<string, unknown>).callMode === null ? (["callMode", "realtimeMode"] as const) : []),
              // A null Realtime with is Default: its provider and voice go, so the Realtime list decides.
              ...((patch as Record<string, unknown>).realtimeProvider === null
                ? (["realtimeProvider", "realtimeVoice"] as const)
                : []),
            ];
      const updated =
        params?.followLists === true
          ? followVoiceLists(agentId, stateDir)
          : stale.length > 0
            ? setAgentVoiceConfig(agentId, patch, stateDir, { remove: stale })
            : setAgentVoiceConfig(agentId, patch, stateDir);
      respond(true, { agentId, config: updated, ownVoice: hasOwnSpeakingVoice(updated) });
    } catch (error) {
      respond(false, undefined, {
        code: "VOICE_CONFIG_SET_FAILED",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
